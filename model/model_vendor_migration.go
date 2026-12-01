package model

import "gorm.io/gorm"

// models.vendor_id 列的物理删除迁移。
//
// 背景（design-v1 §16#14）：供应商（Vendors）前后端已物理删除，模型不再归属
// 任何供应商；字段已从 Model 结构体与全部契约里删除，这里把库里残留的列一并
// 删掉，避免"结构体没有但库里有"的长期漂移。
//
// 幂等：列不存在直接返回。SQLite < 3.35 不支持 DROP COLUMN 时明确跳过并记
// 日志（列残留无害）；**支持但删除失败必须上抛**，不能再只 SysError 后继续。
func migrateDropModelVendorID(db *gorm.DB) error {
	if db == nil {
		return nil
	}
	if !db.Migrator().HasTable(&Model{}) {
		return nil
	}
	return dropLegacyColumn(db, &Model{}, "models", "vendor_id")
}
