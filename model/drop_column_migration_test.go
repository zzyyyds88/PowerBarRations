package model

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

// SQLite 版本判定：3.35.0 起支持 ALTER TABLE DROP COLUMN。
func TestSQLiteVersionAtLeast(t *testing.T) {
	cases := []struct {
		version string
		want    bool
	}{
		{"3.35.0", true},
		{"3.35.5", true},
		{"3.46.1", true},
		{"4.0.0", true},
		{"3.34.1", false},
		{"3.8.11", false},
		{"2.99.99", false},
	}
	for _, c := range cases {
		got, err := sqliteVersionAtLeast(c.version, sqliteDropColumnMajor, sqliteDropColumnMinor, sqliteDropColumnPatch)
		require.NoError(t, err, c.version)
		assert.Equal(t, c.want, got, c.version)
	}

	_, err := sqliteVersionAtLeast("not-a-version", 3, 35, 0)
	assert.Error(t, err, "无法解析的版本必须报错，不得静默当作支持")
}

// dropLegacyColumn：列存在时删除成功；列不存在时幂等返回。
func TestDropLegacyColumn(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	require.NoError(t, err)
	if sqlDB, err := db.DB(); err == nil {
		sqlDB.SetMaxOpenConns(1)
	}

	type legacyTable struct {
		Id       int    `gorm:"primaryKey"`
		Name     string `gorm:"size:32"`
		Obsolete string `gorm:"size:32"`
	}
	require.NoError(t, db.AutoMigrate(&legacyTable{}))
	assert.True(t, db.Migrator().HasColumn(&legacyTable{}, "obsolete"))

	require.NoError(t, dropLegacyColumn(db, &legacyTable{}, "legacy_tables", "obsolete"))
	assert.False(t, db.Migrator().HasColumn(&legacyTable{}, "obsolete"), "支持 DROP COLUMN 时必须真的删掉")

	// 幂等：第二次调用直接返回。
	require.NoError(t, dropLegacyColumn(db, &legacyTable{}, "legacy_tables", "obsolete"))

	// nil 库必须报错而不是静默成功。
	assert.Error(t, dropLegacyColumn(nil, &legacyTable{}, "legacy_tables", "obsolete"))
}
