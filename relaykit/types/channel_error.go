package types

// ChannelError 只承载"哪次尝试失败"的身份信息，供日志与错误上报使用。
//
// M7（design-v1 §19.3）：AutoBan 随渠道 auto-disable 状态机一并删除——失败
// 不再触发任何渠道级状态写回，运行态回避由 internal/route 的成员级冷却/熔断
// 承担。
type ChannelError struct {
	ChannelId   int    `json:"channel_id"`
	ChannelType int    `json:"channel_type"`
	ChannelName string `json:"channel_name"`
	IsMultiKey  bool   `json:"is_multi_key"`
	UsingKey    string `json:"using_key"`
}

func NewChannelError(channelId int, channelType int, channelName string, isMultiKey bool, usingKey string) *ChannelError {
	return &ChannelError{
		ChannelId:   channelId,
		ChannelType: channelType,
		ChannelName: channelName,
		IsMultiKey:  isMultiKey,
		UsingKey:    usingKey,
	}
}
