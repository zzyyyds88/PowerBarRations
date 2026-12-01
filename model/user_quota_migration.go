package model

import "gorm.io/gorm"

// User 表配额 / 邀请列的物理删除迁移。
//
// 背景（design-v1 §3.4）：User 在多用户面删除后只保留为记账/归属锚点，
// 设计明令"不允许出现配额字段（quota/remain_quota/used_quota）"；aff_code
// （邀请返利）同属已删除的多用户/邀请子系统，结构体字段与全部读写方已移除
// （GetUserQuota / UpdateUserUsedQuota / 批量写回聚合器），这里把库里残留的列
// 一并删掉，避免"结构体没有但库里有"的长期漂移。request_count 不在禁令清单内，
// 保守保留。
//
// 幂等：列不存在直接返回。SQLite < 3.35 不支持 DROP COLUMN 时明确跳过并记
// 日志（列残留无害）；**支持但删除失败必须上抛**，不能再只 SysError 后继续。
func migrateDropUserQuotaColumns(db *gorm.DB) error {
	if db == nil {
		return nil
	}
	if !db.Migrator().HasTable(&User{}) {
		return nil
	}
	for _, column := range []string{"quota", "used_quota", "aff_code"} {
		if err := dropLegacyColumn(db, &User{}, "users", column); err != nil {
			return err
		}
	}
	return nil
}
