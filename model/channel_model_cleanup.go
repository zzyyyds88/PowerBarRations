package model

import (
	"sort"

	"gorm.io/gorm"
)

// RemovedModelCleanup 是"渠道模型收窄"清理引用后的结果，与 RetireResult 同口径
// （design-v1 §7.9 的解除引用步骤），只是范围圈定在被移除的模型而不是整个渠道：
//   - 散成员按 (渠道, 所选模型) 摘除；
//   - 成员组只摘命中的条目（组是复用模板，保留；变空的组记入 GroupsEmptied）；
//   - 清理后零有效成员的车道整条删除，仍有效的记入 LanesCleaned。
type RemovedModelCleanup struct {
	LanesCleaned   []string `json:"lanes_cleaned"`
	LanesDeleted   []string `json:"lanes_deleted"`
	GroupsAffected []string `json:"groups_affected"`
	GroupsEmptied  []string `json:"groups_emptied"`
}

// CleanupReferencesForRemovedModelsTx 在同一事务里把"被移除的模型"从车道与成员组
// 中摘除。调用方必须先以 RemovedModelReferences 把引用清单交用户确认（或 dry-run
// 预览），再在事务内重查后调用本函数；它不做引用守卫，只做清理。
func CleanupReferencesForRemovedModelsTx(db *gorm.DB, channelId int, removed []string) (*RemovedModelCleanup, error) {
	if db == nil {
		db = DB
	}
	out := &RemovedModelCleanup{
		LanesCleaned:   []string{},
		LanesDeleted:   []string{},
		GroupsAffected: []string{},
		GroupsEmptied:  []string{},
	}
	removedSet := normalizedStringSet(removed)
	if channelId <= 0 || len(removedSet) == 0 {
		return out, nil
	}
	removedList := sortedKeys(removedSet)

	// ① 散成员：按 (渠道, 所选模型) 判定（历史空 model 用车道名兜底，
	// 与引用守卫同一口径）。
	members, err := removedDirectLaneMembersWith(db, channelId, removedList)
	if err != nil {
		return nil, err
	}
	laneIDSet := make(map[int]bool)
	if len(members) > 0 {
		memberIDs := make([]int, 0, len(members))
		for i := range members {
			memberIDs = append(memberIDs, members[i].Id)
			laneIDSet[members[i].LaneId] = true
		}
		if err := db.Where("id IN ?", memberIDs).Delete(&LaneMember{}).Error; err != nil {
			return nil, err
		}
	}

	// ② 成员组条目：只摘命中 (渠道, 模型) 的行，组本身保留。
	emptiedGroupIDs := make(map[int]bool)
	if hasMemberGroupItemsTable(db) {
		var groupIDs []int
		if err := db.Model(&MemberGroupItem{}).
			Where("channel_id = ? AND model IN ?", channelId, removedList).
			Distinct().Pluck("group_id", &groupIDs).Error; err != nil {
			return nil, err
		}
		if len(groupIDs) > 0 {
			if err := db.Where("channel_id = ? AND model IN ? AND group_id IN ?", channelId, removedList, groupIDs).
				Delete(&MemberGroupItem{}).Error; err != nil {
				return nil, err
			}
			var groups []MemberGroup
			if err := db.Where("id IN ?", groupIDs).Order("name").Find(&groups).Error; err != nil {
				return nil, err
			}
			for i := range groups {
				out.GroupsAffected = append(out.GroupsAffected, groups[i].Name)
				var left int64
				if err := db.Model(&MemberGroupItem{}).
					Where("group_id = ?", groups[i].Id).Count(&left).Error; err != nil {
					return nil, err
				}
				if left == 0 {
					out.GroupsEmptied = append(out.GroupsEmptied, groups[i].Name)
					emptiedGroupIDs[groups[i].Id] = true
				}
			}
			var groupLaneIDs []int
			if err := db.Model(&LaneMember{}).
				Where("group_id IN ?", groupIDs).
				Distinct().Pluck("lane_id", &groupLaneIDs).Error; err != nil {
				return nil, err
			}
			for _, id := range groupLaneIDs {
				laneIDSet[id] = true
			}
		}
	}

	if len(laneIDSet) == 0 {
		return out, nil
	}

	// ③ 受影响车道：清理后零有效成员的整条删除（含组引用壳，与退役同判定），
	// 仍有效的记 cleaned。有效成员 = 剩余散成员 + 指向未变空组的引用行。
	laneIDs := make([]int, 0, len(laneIDSet))
	for id := range laneIDSet {
		laneIDs = append(laneIDs, id)
	}
	var lanes []Lane
	if err := db.Where("id IN ?", laneIDs).Order("name").Find(&lanes).Error; err != nil {
		return nil, err
	}
	for i := range lanes {
		lane := &lanes[i]
		var remaining []LaneMember
		if err := db.Where("lane_id = ?", lane.Id).Find(&remaining).Error; err != nil {
			return nil, err
		}
		effective := 0
		for j := range remaining {
			m := &remaining[j]
			switch {
			case m.GroupId == 0:
				if m.ChannelId > 0 {
					effective++
				}
			default:
				if !emptiedGroupIDs[m.GroupId] {
					effective++
				}
			}
		}
		if effective == 0 {
			if err := db.Where("lane_id = ?", lane.Id).Delete(&LaneMember{}).Error; err != nil {
				return nil, err
			}
			if err := db.Delete(&Lane{}, lane.Id).Error; err != nil {
				return nil, err
			}
			out.LanesDeleted = append(out.LanesDeleted, lane.Name)
		} else {
			out.LanesCleaned = append(out.LanesCleaned, lane.Name)
		}
	}
	sort.Strings(out.LanesCleaned)
	sort.Strings(out.LanesDeleted)
	// GroupsAffected/GroupsEmptied 已按 name 升序（查询 Order("name")）。
	return out, nil
}