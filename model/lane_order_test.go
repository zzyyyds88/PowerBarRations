package model

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// 车道间展示顺序（design-v1 §7.1、api-spec §4.2/§5.7）：
// priority 只决定管理面排列，不参与选路；整体重排必须覆盖全部车道名各一次。

func setupLaneOrderTest(t *testing.T) {
	t.Helper()
	setupLaneTest(t)
	for _, name := range []string{"lane-a", "lane-b", "lane-c"} {
		require.NoError(t, DB.Create(&Lane{Name: name, Enabled: true, Mode: LaneModeFailover}).Error)
	}
}

func lanePriorities(t *testing.T) map[string]int {
	t.Helper()
	lanes, err := ListLanes()
	require.NoError(t, err)
	out := make(map[string]int, len(lanes))
	for _, lane := range lanes {
		out[lane.Name] = lane.Priority
	}
	return out
}

func TestReorderLanesWritesDescendingPriority(t *testing.T) {
	setupLaneOrderTest(t)

	changed, err := ReorderLanes([]string{"lane-c", "lane-a", "lane-b"})
	require.NoError(t, err)
	assert.Equal(t, 3, changed)

	got := lanePriorities(t)
	assert.Equal(t, 3, got["lane-c"], "列表第一个应拿到最大 priority")
	assert.Equal(t, 2, got["lane-a"])
	assert.Equal(t, 1, got["lane-b"])

	// ListLanes 已按 priority desc 排序，路由页直接消费。
	lanes, err := ListLanes()
	require.NoError(t, err)
	require.Len(t, lanes, 3)
	assert.Equal(t, []string{"lane-c", "lane-a", "lane-b"},
		[]string{lanes[0].Name, lanes[1].Name, lanes[2].Name})
}

func TestReorderLanesIsIdempotent(t *testing.T) {
	setupLaneOrderTest(t)
	_, err := ReorderLanes([]string{"lane-a", "lane-b", "lane-c"})
	require.NoError(t, err)

	changed, err := ReorderLanes([]string{"lane-a", "lane-b", "lane-c"})
	require.NoError(t, err)
	assert.Equal(t, 0, changed, "顺序未变时不应产生写入")
}

func TestReorderLanesRejectsIncompleteOrUnknownNames(t *testing.T) {
	cases := map[string][]string{
		"缺名":  {"lane-a", "lane-b"},
		"重名":  {"lane-a", "lane-a", "lane-b"},
		"未知名": {"lane-a", "lane-b", "lane-x"},
		"空列表": {},
	}
	for name, names := range cases {
		t.Run(name, func(t *testing.T) {
			setupLaneOrderTest(t)
			before := lanePriorities(t)

			_, err := ReorderLanes(names)
			require.ErrorIs(t, err, ErrLaneOrderInvalid)

			// 校验失败不得留下中间态。
			assert.Equal(t, before, lanePriorities(t))
		})
	}
}

func TestValidateLaneOrderDoesNotWrite(t *testing.T) {
	setupLaneOrderTest(t)
	before := lanePriorities(t)

	require.NoError(t, ValidateLaneOrder([]string{"lane-b", "lane-c", "lane-a"}))
	assert.Equal(t, before, lanePriorities(t), "dry-run 校验不得写库")

	require.ErrorIs(t, ValidateLaneOrder([]string{"lane-b"}), ErrLaneOrderInvalid)
}
