package operation_setting

import "testing"

// M7（design-v1 §19.3）：auto_ban_only / passive_recovery 是 auto-disable 渠道
// 状态机的巡检模式，已随状态机物理删除。历史配置值一律归一为 scheduled_all，
// 不保留兼容分支，也不允许重新写回另两种模式。
func TestMonitorSettingNormalizesRemovedChannelTestModes(t *testing.T) {
	old := monitorSetting
	t.Cleanup(func() { monitorSetting = old })

	for _, legacy := range []string{"auto_ban_only", "passive_recovery", "scheduled_all", ""} {
		t.Run(legacy, func(t *testing.T) {
			monitorSetting = MonitorSetting{ChannelTestMode: legacy}
			setting := GetMonitorSetting()
			if setting.ChannelTestMode != ChannelTestModeScheduledAll {
				t.Fatalf("ChannelTestMode = %q, want %q", setting.ChannelTestMode, ChannelTestModeScheduledAll)
			}
		})
	}
}
