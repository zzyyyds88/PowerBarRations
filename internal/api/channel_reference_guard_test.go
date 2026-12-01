package api

import (
	"encoding/json"
	"net/http"
	"testing"

	"github.com/zzyyyds88/PowerBarRations/common"
	"github.com/zzyyyds88/PowerBarRations/model"

	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func setupGroupReferencedLane(t *testing.T) (*model.Channel, *model.MemberGroup, *model.Lane) {
	t.Helper()
	db := model.DB
	channel := &model.Channel{
		Name: "group-ref-ch", Type: 1, Key: "sk", Status: common.ChannelStatusEnabled,
		Group: "default", Models: "m-1,m-2",
	}
	require.NoError(t, db.Create(channel).Error)
	group := &model.MemberGroup{Name: "group-ref", Members: []model.MemberGroupItem{
		{ChannelId: channel.Id, Model: "m-1", Priority: 1},
	}}
	require.NoError(t, model.UpsertMemberGroup(group))
	lane := &model.Lane{
		Name: "group-ref-lane", Enabled: true, Mode: model.LaneModeFailover,
		Members: []model.LaneMember{{GroupId: group.Id, Priority: 1}},
	}
	require.NoError(t, model.UpsertLane(lane))
	return channel, group, lane
}

func TestDeleteChannelBlockedByMemberGroup(t *testing.T) {
	setupAPITestDB(t)
	channel, group, _ := setupGroupReferencedLane(t)

	recorder := callAPI(t, http.MethodDelete, "/api/v1/channels/"+channel.Name, "", DeleteChannel,
		gin.Params{{Key: "name", Value: channel.Name}})
	require.Equal(t, http.StatusConflict, recorder.Code, recorder.Body.String())

	var body struct {
		Error struct {
			Code    string `json:"code"`
			Details struct {
				Lanes  []string `json:"lanes"`
				Groups []string `json:"groups"`
			} `json:"details"`
		} `json:"error"`
	}
	require.NoError(t, json.Unmarshal(recorder.Body.Bytes(), &body))
	assert.Equal(t, "conflict", body.Error.Code)
	assert.Contains(t, body.Error.Details.Lanes, "group-ref-lane")
	assert.Contains(t, body.Error.Details.Groups, group.Name)

	// 渠道必须还在。
	_, err := model.GetChannelByName(channel.Name)
	require.NoError(t, err)
}

func TestPutChannelModelRemovalBlockedByMemberGroup(t *testing.T) {
	setupAPITestDB(t)
	channel, group, _ := setupGroupReferencedLane(t)

	// 未确认时返回引用清单，供控制台弹确认框（与渠道退役同口径）。
	recorder := callAPI(t, http.MethodPut,
		"/api/v1/channels/"+channel.Name,
		`{"models":["m-2"]}`, PutChannel,
		gin.Params{{Key: "name", Value: channel.Name}})
	require.Equal(t, http.StatusConflict, recorder.Code, recorder.Body.String())

	var blocked struct {
		Error struct {
			Details struct {
				Groups []string `json:"groups"`
			} `json:"details"`
		} `json:"error"`
	}
	require.NoError(t, json.Unmarshal(recorder.Body.Bytes(), &blocked))
	assert.Contains(t, blocked.Error.Details.Groups, group.Name)

	// ?force=1 = 已确认：按退役同口径摘除成员组条目并落库。
	recorder = callAPI(t, http.MethodPut,
		"/api/v1/channels/"+channel.Name+"?force=1",
		`{"models":["m-2"]}`, PutChannel,
		gin.Params{{Key: "name", Value: channel.Name}})
	require.Equal(t, http.StatusOK, recorder.Code, recorder.Body.String())

	var okBody struct {
		GroupsAffected []string `json:"groups_affected"`
		GroupsEmptied  []string `json:"groups_emptied"`
	}
	require.NoError(t, json.Unmarshal(recorder.Body.Bytes(), &okBody))
	assert.Contains(t, okBody.GroupsAffected, group.Name)

	saved, err := model.GetChannelByName(channel.Name)
	require.NoError(t, err)
	assert.Equal(t, []string{"m-2"}, saved.GetModels(), "确认后模型收窄落库")

	var items int64
	require.NoError(t, model.DB.Model(&model.MemberGroupItem{}).Where("group_id = ?", group.Id).Count(&items).Error)
	assert.Zero(t, items, "被移除模型的组条目应被摘除")
	assert.Contains(t, okBody.GroupsEmptied, group.Name)
}

func TestCleanupLaneMembersKeepsEmptiedGroupAndLane(t *testing.T) {
	setupAPITestDB(t)
	channel, group, lane := setupGroupReferencedLane(t)
	// 绕过渠道删除守卫，制造历史悬空组项。
	require.NoError(t, model.DB.Delete(&model.Channel{}, channel.Id).Error)

	recorder := callAPI(t, http.MethodPost, "/api/v1/lanes/cleanup-members", "", CleanupLaneMembers, nil)
	require.Equal(t, http.StatusOK, recorder.Code, recorder.Body.String())

	var body struct {
		CleanedLanes  []string `json:"cleaned_lanes"`
		DeletedLanes  []string `json:"deleted_lanes"`
		CleanedGroups []string `json:"cleaned_groups"`
		DeletedGroups []string `json:"deleted_groups"`
	}
	require.NoError(t, json.Unmarshal(recorder.Body.Bytes(), &body))
	assert.Contains(t, body.CleanedGroups, group.Name)
	assert.Empty(t, body.DeletedGroups, "空组合法：清理不再删组")
	assert.Empty(t, body.DeletedLanes, "空组合法：引用组不因此删车道")

	kept, err := model.GetMemberGroupByName(group.Name)
	require.NoError(t, err, "组保留为空组")
	assert.Empty(t, kept.Members)

	keptLane, err := model.GetLaneByName(lane.Name)
	require.NoError(t, err, "车道保留组引用")
	assert.Len(t, keptLane.Members, 1)
	assert.Equal(t, group.Id, keptLane.Members[0].GroupId)
}
