package api

import (
	"sort"
	"strings"
	"sync"

	"github.com/zzyyyds88/PowerBarRations/internal/apierr"

	"github.com/gin-gonic/gin"
)

// 保留名校验（M4 T4.3）：渠道、客户端密钥、成员组都是**按名寻址**的资源，
// 若名称等于同一前缀下的静态路由段，静态路由会优先命中，导致该对象无法按名
// 访问。最典型的故障：渠道名恰为 `disabled` 时，`DELETE /api/channels/disabled`
// 命中批量删除端点而不是删除该渠道（gin 静态段优先于 :name），渠道永远删不掉。
//
// 黑名单**由已注册路由表派生**（SetReservedSegmentsFromRoutes），不在 handler
// 里手写清单：新增静态段后漏登记会让上一个路由在启动后仍然可被同名对象劫持，
// 而派生逻辑自动覆盖。router 层的 TestReservedSegmentsDerivedFromRoutes 把
// "SetPBRRouter 实际注册集合"与派生结果对齐，防止只改路由不改校验。
const (
	resourceChannels     = "channels"
	resourceKeys         = "keys"
	resourceLanes        = "lanes"
	resourceMemberGroups = "member-groups"
)

var reservedSegments = struct {
	mu         sync.RWMutex
	byResource map[string]map[string]struct{}
}{byResource: map[string]map[string]struct{}{}}

// SetReservedSegmentsFromRoutes 从 gin 已注册路由派生每个资源的保留静态段。
//
// 只扫描 `/api/v1/{resource}/...` 的规范前缀（`/api` 是兼容别名，同一路由会
// 注册两次，扫一遍即可）。路径段中以 `:`/`*` 开头的是参数段，不参与保留。
func SetReservedSegmentsFromRoutes(routes []gin.RouteInfo) {
	resources := []string{resourceChannels, resourceKeys, resourceLanes, resourceMemberGroups}
	index := make(map[string]map[string]struct{}, len(resources))
	for _, resource := range resources {
		index[resource] = map[string]struct{}{}
	}
	const prefix = "/api/v1/"
	for _, info := range routes {
		if !strings.HasPrefix(info.Path, prefix) {
			continue
		}
		rest := strings.TrimPrefix(info.Path, prefix)
		for _, resource := range resources {
			remainder, ok := strings.CutPrefix(rest, resource+"/")
			if !ok {
				continue
			}
			for _, segment := range strings.Split(remainder, "/") {
				if segment == "" || strings.HasPrefix(segment, ":") || strings.HasPrefix(segment, "*") {
					continue
				}
				index[resource][segment] = struct{}{}
			}
			break
		}
	}
	reservedSegments.mu.Lock()
	reservedSegments.byResource = index
	reservedSegments.mu.Unlock()
}

// IsReservedResourceName 判断名称是否与静态路由段冲突（大小写不敏感：
// `/Channels/Status` 与 `/channels/status` 在控制台里同样容易误读，一并拒绝）。
func IsReservedResourceName(resource, name string) bool {
	normalized := strings.ToLower(strings.TrimSpace(name))
	if normalized == "" {
		return false
	}
	reservedSegments.mu.RLock()
	defer reservedSegments.mu.RUnlock()
	_, reserved := reservedSegments.byResource[resource][normalized]
	return reserved
}

// ReservedSegmentsForTest 返回某资源当前生效的保留段（排序后），供守卫测试。
func ReservedSegmentsForTest(resource string) []string {
	reservedSegments.mu.RLock()
	defer reservedSegments.mu.RUnlock()
	out := make([]string, 0, len(reservedSegments.byResource[resource]))
	for segment := range reservedSegments.byResource[resource] {
		out = append(out, segment)
	}
	sort.Strings(out)
	return out
}

// reservedNameError 构造保留名冲突的错误。
//
// 用 400 + reserved_name：这是"对象名非法"，不是对象不存在（404）或重名（409）。
// hint 指明改法；渠道还给出 legacy 数据的逃生通道（retire 走 :name 参数路由，
// 不会被静态段劫持）。
func reservedNameError(resource, name string) *apiError {
	hint := "choose a different name"
	switch resource {
	case resourceChannels:
		hint = "choose a different channel name; a legacy channel already using this name can be removed via POST /api/v1/channels/{name}/retire"
	case resourceKeys:
		hint = "choose a different key name (POST /api/v1/keys)"
	case resourceMemberGroups:
		hint = "choose a different member group name"
	}
	return &apiError{
		status:  400,
		code:    apierr.CodeReservedName,
		message: resource + " name '" + name + "' conflicts with a static API route segment",
		hint:    hint,
	}
}