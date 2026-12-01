package model

import "gorm.io/gorm"

// 渠道 priority / weight 列的物理删除迁移。
//
// 背景（design-v1 §16#14）：路由顺序只在车道的成员顺序上，渠道不再参与排序；
// 两个字段已从 Channel 结构体与全部契约里删除，这里把库里残留的列一并删掉，
// 避免"结构体没有但库里有"的长期漂移。
//
// 幂等：列不存在直接返回。SQLite < 3.35 不支持 DROP COLUMN 时明确跳过并记
// 日志（列残留无害）；**支持但删除失败必须上抛**，由启动流程中止，不能再
// 只 SysError 后继续（M5：静默失败会掩盖 schema 漂移）。
func migrateDropChannelPriorityWeight(db *gorm.DB) error {
	if db == nil {
		return nil
	}
	if !db.Migrator().HasTable(&Channel{}) {
		return nil
	}
	for _, column := range []string{"priority", "weight"} {
		if err := dropLegacyColumn(db, &Channel{}, "channels", column); err != nil {
			return err
		}
	}
	return nil
}
