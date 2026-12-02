package service

// M7（design-v1 §19.3 / ADR 0016）：渠道 auto-disable 状态机已物理删除。
//
// 判定依据：渠道/成员的**运行态回避**由 `internal/route` 的成员级冷却与熔断
// 承担（design §7.5），它们是进程内、会自愈、按成员粒度的；把整个渠道写回
// 停用是第二套状态机，会与熔断互相打架（一个渠道被关掉后熔断就再没有机会
// 自愈），且会在无人值守时静默把渠道从成员链上摘掉。
//
// 因此本文件不再包含 DisableChannel / EnableChannel / ShouldDisableChannel /
// ShouldEnableChannel / formatNotifyType。请求失败的正确处置在 `internal/route`：
// 软故障冷却、硬故障按倍率冷却、耗尽收敛 503（design §7.4/§7.5）。