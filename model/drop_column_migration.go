package model

import (
	"fmt"

	"github.com/zzyyyds88/PowerBarRations/common"

	"gorm.io/gorm"
)

// SQLite 从 3.35.0 起才支持 `ALTER TABLE ... DROP COLUMN`。更旧的版本会直接
// 报错；此时遗留列残留不影响运行（代码已不再读写它们），因此明确跳过并记
// 日志，而不是把启动弄挂。
const (
	sqliteDropColumnMajor = 3
	sqliteDropColumnMinor = 35
	sqliteDropColumnPatch = 0
)

// sqliteDropColumnSupport 返回当前连接是否支持 DROP COLUMN 以及 SQLite 版本。
//
// 部署矩阵只有 SQLite：不再为 MySQL/PostgreSQL 维护专用迁移分支，非 SQLite
// 方言直接按"支持 DROP COLUMN"走通用路径（由调用方的错误上抛兜底）。
func sqliteDropColumnSupport(db *gorm.DB) (supported bool, version string, err error) {
	if db == nil {
		return false, "", fmt.Errorf("inspect drop column support: database is nil")
	}
	if db.Dialector.Name() != "sqlite" {
		return true, "", nil
	}
	if err := db.Raw("SELECT sqlite_version()").Scan(&version).Error; err != nil {
		return false, "", fmt.Errorf("read sqlite version: %w", err)
	}
	supported, err = sqliteVersionAtLeast(version, sqliteDropColumnMajor, sqliteDropColumnMinor, sqliteDropColumnPatch)
	if err != nil {
		return false, version, err
	}
	return supported, version, nil
}

// sqliteVersionAtLeast 解析 "3.46.1" 这类版本号并比较。
func sqliteVersionAtLeast(version string, major, minor, patch int) (bool, error) {
	var gotMajor, gotMinor, gotPatch int
	n, err := fmt.Sscanf(version, "%d.%d.%d", &gotMajor, &gotMinor, &gotPatch)
	if err != nil && n < 2 {
		return false, fmt.Errorf("parse sqlite version %q: %w", version, err)
	}
	for _, cmp := range []struct{ got, want int }{
		{gotMajor, major}, {gotMinor, minor}, {gotPatch, patch},
	} {
		if cmp.got != cmp.want {
			return cmp.got > cmp.want, nil
		}
	}
	return true, nil
}

// dropLegacyColumn 依据 SQLite 版本能力删除一个遗留列。
//
//   - 列不存在：直接返回（幂等）；
//   - SQLite < 3.35：明确跳过并记录日志（列残留无害）；
//   - 支持但删除失败：**返回错误**，调用方必须中止启动/迁移，不得只
//     SysError 后继续（静默失败会留下"结构体没有但库里有"的长期漂移）。
func dropLegacyColumn(db *gorm.DB, model any, table, column string) error {
	if db == nil {
		return fmt.Errorf("drop legacy column %s.%s: database is nil", table, column)
	}
	if !db.Migrator().HasColumn(model, column) {
		return nil
	}
	supported, version, err := sqliteDropColumnSupport(db)
	if err != nil {
		return err
	}
	if !supported {
		common.SysLog(fmt.Sprintf(
			"pbr: skip dropping legacy column %s.%s: SQLite %s < %d.%d.%d has no ALTER TABLE DROP COLUMN",
			table, column, version, sqliteDropColumnMajor, sqliteDropColumnMinor, sqliteDropColumnPatch))
		return nil
	}
	if err := db.Migrator().DropColumn(model, column); err != nil {
		return fmt.Errorf("drop legacy column %s.%s: %w", table, column, err)
	}
	// 驱动的 DDL 重写对非 GORM 生成的 DDL（例如未加引号的列定义）可能返回
	// nil 却没有真正删列。回读确认，避免"看起来删了、库结构其实没变"。
	if db.Dialector.Name() == "sqlite" && db.Migrator().HasColumn(model, column) {
		return fmt.Errorf("drop legacy column %s.%s: driver reported success but column is still present", table, column)
	}
	common.SysLog("pbr: dropped legacy column " + table + "." + column)
	return nil
}
