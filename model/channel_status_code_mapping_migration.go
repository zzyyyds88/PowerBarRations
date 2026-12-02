package model

import "gorm.io/gorm"

// migrateDropChannelStatusCodeMapping 物理删除渠道表的历史列
// `status_code_mapping`（M7 / design-v1 §19.3 / ADR 0016）。
//
// 背景：渠道级状态码映射曾允许把上游码改写成客户端可见码（ADR 0013）。ADR 0016
// 把对外状态码收敛到 `internal/gateway` 的唯一投影点，该字段随即停止生效；M7
// 连同结构体字段、解析函数、配置导出与全部 25 处调用点一起删除。这里把库里
// 残留的列一并删掉，避免「结构体没有但库里有」的长期漂移。
//
// 幂等：列不存在直接返回。SQLite < 3.35 不支持 DROP COLUMN 时明确跳过并记日志
// （列残留无害）；支持但删除失败必须上抛（沿用 dropLegacyColumn 的约定）。
func migrateDropChannelStatusCodeMapping(db *gorm.DB) error {
	if db == nil {
		return nil
	}
	if !db.Migrator().HasTable(&Channel{}) {
		return nil
	}
	return dropLegacyColumn(db, &Channel{}, "channels", "status_code_mapping")
}
