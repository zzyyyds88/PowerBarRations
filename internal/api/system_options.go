package api

import (
	"encoding/json"
	"errors"
	"net/http"
	"sort"
	"strconv"
	"strings"

	"github.com/zzyyyds88/PowerBarRations/common"
	"github.com/zzyyyds88/PowerBarRations/internal/apierr"
	"github.com/zzyyyds88/PowerBarRations/internal/netguard"
	"github.com/zzyyyds88/PowerBarRations/internal/route"
	"github.com/zzyyyds88/PowerBarRations/internal/webhook"
	"github.com/zzyyyds88/PowerBarRations/model"
	"github.com/zzyyyds88/PowerBarRations/setting/operation_setting"

	"github.com/gin-gonic/gin"
)

// 全局选项（api-spec §5.1）。W2 只暴露与容错/熔断相关的键；其余系统选项在 W3 补齐。
//
// 读写在迁移基座的 options 表上（PUT 落库 + 进 common.OptionMap），所以重启后仍在。
// 关键词条目属部署数据，只经 API 读写，不进仓库（design-v1 §7.6）。

type systemOptions struct {
	CircuitFailureThreshold    float64        `json:"circuit_failure_threshold"`
	CircuitOpenSeconds         int            `json:"circuit_open_seconds"`
	CircuitMaxOpenSeconds      int            `json:"circuit_max_open_seconds"`
	CircuitRollingMinSamples   int            `json:"circuit_rolling_min_samples"`
	CircuitRollingFailureRate  float64        `json:"circuit_rolling_failure_rate"`
	CircuitHalfOpenSuccesses   int            `json:"circuit_half_open_successes"`
	CircuitAllowedFails        map[string]int `json:"circuit_allowed_fails"`
	RejectStreakThreshold      int            `json:"reject_streak_threshold"`
	RejectCooldownSeconds      int            `json:"reject_cooldown_seconds"`
	UpstreamBurstThreshold     int            `json:"upstream_burst_threshold"`
	UpstreamBurstWindowSeconds int            `json:"upstream_burst_window_seconds"`
	LogRetentionDays           int            `json:"log_retention_days"`
	ProbeConcurrency           int            `json:"probe_concurrency"`
	AutomaticEnableChannel     bool           `json:"automatic_enable_channel_enabled"`
	AutomaticDisableChannel    bool           `json:"automatic_disable_channel_enabled"`
	AutomaticDisableKeywords   []string       `json:"automatic_disable_keywords"`
	// LaneDefaults 默认六键：新建/一键固化车道写入的初值，也是车道未显式配置时的回落值。
	// 指针用于区分"配置文件里没有这个字段"（保持原值）与"显式给了值"。
	LaneDefaults *model.LaneRelayConfig `json:"lane_defaults,omitempty"`
	// AllowPrivateUpstream 是否放行内网出站目标（渠道 base_url/proxy、webhook、
	// fetch-models）。默认 false；家庭内网自建上游等场景显式打开（M4 T4.2）。
	AllowPrivateUpstream bool `json:"allow_private_upstream"`
}

type systemOptionsPatch struct {
	CircuitFailureThreshold    *float64               `json:"circuit_failure_threshold"`
	CircuitOpenSeconds         *int                   `json:"circuit_open_seconds"`
	CircuitMaxOpenSeconds      *int                   `json:"circuit_max_open_seconds"`
	CircuitRollingMinSamples   *int                   `json:"circuit_rolling_min_samples"`
	CircuitRollingFailureRate  *float64               `json:"circuit_rolling_failure_rate"`
	CircuitHalfOpenSuccesses   *int                   `json:"circuit_half_open_successes"`
	CircuitAllowedFails        *map[string]int        `json:"circuit_allowed_fails"`
	RejectStreakThreshold      *int                   `json:"reject_streak_threshold"`
	RejectCooldownSeconds      *int                   `json:"reject_cooldown_seconds"`
	UpstreamBurstThreshold     *int                   `json:"upstream_burst_threshold"`
	UpstreamBurstWindowSeconds *int                   `json:"upstream_burst_window_seconds"`
	LogRetentionDays           *int                   `json:"log_retention_days"`
	ProbeConcurrency           *int                   `json:"probe_concurrency"`
	AutomaticEnableChannel     *bool                  `json:"automatic_enable_channel_enabled"`
	AutomaticDisableChannel    *bool                  `json:"automatic_disable_channel_enabled"`
	AutomaticDisableKeywords   *[]string              `json:"automatic_disable_keywords"`
	LaneDefaults               *model.LaneRelayConfig `json:"lane_defaults"`
	AllowPrivateUpstream       *bool                  `json:"allow_private_upstream"`
}

// validateLaneDefaults 校验默认六键：四个"必须为正"的时长/预算、两个允许为 0 的间隔。
func validateLaneDefaults(cfg *model.LaneRelayConfig) error {
	if cfg == nil {
		return nil
	}
	switch {
	case cfg.MemberMaxAttempts <= 0:
		return errors.New("lane_defaults.member_max_attempts must be > 0")
	case cfg.MemberMaxAttempts > model.MaxLaneMemberAttempts:
		return errors.New("lane_defaults.member_max_attempts must be <= 10")
	case cfg.MemberRetryIntervalSeconds > model.MaxLaneDurationSeconds,
		cfg.MemberNonStreamResponseTimeoutSeconds > model.MaxLaneDurationSeconds,
		cfg.MemberStreamFirstEventTimeoutSeconds > model.MaxLaneDurationSeconds,
		cfg.MemberCooldownSeconds > model.MaxLaneDurationSeconds,
		cfg.MemberAffinitySeconds > model.MaxLaneDurationSeconds:
		return errors.New("lane_defaults duration/interval must be <= 604800 seconds")
	case cfg.MemberRetryIntervalSeconds < 0:
		return errors.New("lane_defaults.member_retry_interval_seconds must be >= 0")
	case cfg.MemberNonStreamResponseTimeoutSeconds <= 0:
		return errors.New("lane_defaults.member_non_stream_response_timeout_seconds must be > 0")
	case cfg.MemberStreamFirstEventTimeoutSeconds <= 0:
		return errors.New("lane_defaults.member_stream_first_event_timeout_seconds must be > 0")
	case cfg.MemberCooldownSeconds <= 0:
		return errors.New("lane_defaults.member_cooldown_seconds must be > 0")
	case cfg.MemberAffinitySeconds < 0:
		return errors.New("lane_defaults.member_affinity_seconds must be >= 0")
	}
	return nil
}

// encodeLaneDefaults 序列化默认六键（写入 option 表）。
func encodeLaneDefaults(cfg *model.LaneRelayConfig) (string, error) {
	if cfg == nil {
		return "", errors.New("lane_defaults is required")
	}
	if err := validateLaneDefaults(cfg); err != nil {
		return "", err
	}
	raw, err := json.Marshal(cfg.Normalize())
	if err != nil {
		return "", err
	}
	return string(raw), nil
}

// currentSystemOptions 汇总当前生效的选项（导出与回读共用）。
//
// 关键词在此**归一化**（trim + 小写）：写入侧 AutomaticDisableKeywordsFromString
// 就是小写化的，而内置默认值是混合大小写。若读侧原样输出，则
//
//	全新实例导出（混合大小写）→ 导入（小写）→ 再导出（小写）
//
// 会让 `export → import(dry_run)` 在第一次往返时就报 options 变更，
// 违反 design-v1 §12.4"export→import(dry_run) diff 为空"的验收口径。
// 关键词本来也是与"小写化后的上游错误信息"做不区分大小写匹配，小写即规范形。
func currentSystemOptions() systemOptions {
	settings := route.CurrentCircuitSettings()
	snapshot := operation_setting.AutomaticDisableKeywordsSnapshot()
	keywords := make([]string, 0, len(snapshot))
	for _, keyword := range snapshot {
		if keyword = strings.ToLower(strings.TrimSpace(keyword)); keyword != "" {
			keywords = append(keywords, keyword)
		}
	}
	laneDefaults := model.DefaultLaneRelayConfig()
	return systemOptions{
		CircuitFailureThreshold:    settings.FailureThreshold,
		CircuitOpenSeconds:         settings.OpenSeconds,
		CircuitMaxOpenSeconds:      settings.MaxOpenSeconds,
		CircuitRollingMinSamples:   settings.RollingMinSamples,
		CircuitRollingFailureRate:  settings.RollingFailureRate,
		CircuitHalfOpenSuccesses:   settings.HalfOpenSuccesses,
		CircuitAllowedFails:        allowedFailsToStrings(settings.AllowedFails),
		RejectStreakThreshold:      settings.RejectStreakThreshold,
		RejectCooldownSeconds:      settings.RejectCooldownSeconds,
		UpstreamBurstThreshold:     currentUpstreamBurstThreshold(),
		UpstreamBurstWindowSeconds: currentUpstreamBurstWindowSeconds(),
		LogRetentionDays:           CurrentLogRetentionDays(),
		ProbeConcurrency:           CurrentProbeConcurrency(),
		AutomaticEnableChannel:     common.AutomaticEnableChannelEnabled,
		AutomaticDisableChannel:    common.AutomaticDisableChannelEnabled,
		AutomaticDisableKeywords:   keywords,
		LaneDefaults:               &laneDefaults,
		AllowPrivateUpstream:       netguard.AllowPrivateUpstream(),
	}
}

// allowedFailsToStrings 把内部错误类型映射转为 JSON 友好的字符串键。
func allowedFailsToStrings(values map[route.ErrorKind]int) map[string]int {
	out := make(map[string]int, len(values))
	for kind, value := range values {
		out[string(kind)] = value
	}
	return out
}

func currentUpstreamBurstThreshold() int {
	common.OptionMapRWMutex.RLock()
	raw := common.OptionMap[route.OptionUpstreamBurstThreshold]
	common.OptionMapRWMutex.RUnlock()
	if value, err := strconv.Atoi(strings.TrimSpace(raw)); err == nil && value > 0 {
		return value
	}
	return 5
}

func currentUpstreamBurstWindowSeconds() int {
	common.OptionMapRWMutex.RLock()
	raw := common.OptionMap[route.OptionUpstreamBurstWindowSeconds]
	common.OptionMapRWMutex.RUnlock()
	if value, err := strconv.Atoi(strings.TrimSpace(raw)); err == nil && value > 0 {
		return value
	}
	return 60
}

// CurrentLogRetentionDays 明细日志保留天数（design-v1 §16.5，默认 30）。
func CurrentLogRetentionDays() int {
	return route.CurrentLogRetentionDays()
}

// applySystemOptions 全量写入选项（导入用）。
func applySystemOptions(options systemOptions) error {
	updates, err := systemOptionsUpdates(options)
	if err != nil {
		return err
	}
	// 一次性事务写入并统一刷新 OptionMap：避免中途失败留下半套选项，
	// 也避免逐键更新时运行态短暂看到混合配置。
	return model.UpdateOptionsBulk(updates)
}

func systemOptionsUpdates(options systemOptions) (map[string]string, error) {
	updates := map[string]string{
		route.OptionCircuitFailureThreshold:    strconv.FormatFloat(options.CircuitFailureThreshold, 'f', -1, 64),
		route.OptionCircuitOpenSeconds:         strconv.Itoa(options.CircuitOpenSeconds),
		route.OptionCircuitMaxOpenSeconds:      strconv.Itoa(options.CircuitMaxOpenSeconds),
		route.OptionUpstreamBurstThreshold:     strconv.Itoa(options.UpstreamBurstThreshold),
		route.OptionUpstreamBurstWindowSeconds: strconv.Itoa(options.UpstreamBurstWindowSeconds),
		"AutomaticEnableChannelEnabled":        strconv.FormatBool(options.AutomaticEnableChannel),
		"AutomaticDisableChannelEnabled":       strconv.FormatBool(options.AutomaticDisableChannel),
	}
	if options.LogRetentionDays > 0 {
		updates[route.OptionLogRetentionDays] = strconv.Itoa(options.LogRetentionDays)
	}
	if options.ProbeConcurrency > 0 {
		updates[route.OptionProbeConcurrency] = strconv.Itoa(options.ProbeConcurrency)
	}
	if options.LaneDefaults != nil {
		encoded, err := encodeLaneDefaults(options.LaneDefaults)
		if err != nil {
			return nil, err
		}
		updates[model.OptionLaneDefaults] = encoded
	}
	if len(options.CircuitAllowedFails) > 0 {
		allowed := make(map[route.ErrorKind]int, len(options.CircuitAllowedFails))
		for kind, value := range options.CircuitAllowedFails {
			if !route.IsAllowedFailKind(kind) {
				return nil, errors.New("circuit_allowed_fails has unknown error kind: " + kind)
			}
			if value <= 0 {
				return nil, errors.New("circuit_allowed_fails." + kind + " must be > 0")
			}
			allowed[route.ErrorKind(kind)] = value
		}
		updates[route.OptionCircuitAllowedFails] = route.EncodeAllowedFails(allowed)
	}
	if options.RejectStreakThreshold > 0 {
		updates[route.OptionRejectStreakThreshold] = strconv.Itoa(options.RejectStreakThreshold)
	}
	if options.RejectCooldownSeconds > 0 {
		updates[route.OptionRejectCooldownSeconds] = strconv.Itoa(options.RejectCooldownSeconds)
	}
	keywords := make([]string, 0, len(options.AutomaticDisableKeywords))
	for _, keyword := range options.AutomaticDisableKeywords {
		if keyword = strings.TrimSpace(keyword); keyword != "" {
			keywords = append(keywords, keyword)
		}
	}
	updates["AutomaticDisableKeywords"] = strings.Join(keywords, "\n")
	// 出站目标白名单开关随配置一起导出/导入（否则搬到新机器后内网渠道会突然被拒）。
	updates[netguard.OptionAllowPrivateUpstream] = strconv.FormatBool(options.AllowPrivateUpstream)
	return updates, nil
}

// GetAllSystemOptions GET /api/system/options/all：完整选项列表（{items}）。
//
// 与基座 GET /api/option/ 的区别：契约固定为 {items}，且把 PBRWebhookTargets
// 的 secret 掩码后再回显。专用 /api/webhooks 仍返回结构化 targets；这里不再
// 提供第二份明文密钥出口。
func GetAllSystemOptions(c *gin.Context) {
	// 先算掩码值：CurrentTargets 会读 OptionMap，不能持有写锁时调用。
	maskedWebhook, err := json.Marshal(maskedTargets(webhook.CurrentTargets()))
	if err != nil {
		apierr.Write(c, http.StatusInternalServerError, apierr.CodeInternalError, "failed to encode webhook targets", "")
		return
	}

	items := make([]gin.H, 0, len(common.OptionMap))
	common.OptionMapRWMutex.RLock()
	for key, value := range common.OptionMap {
		if key == "theme.frontend" {
			continue
		}
		// 与基座同一敏感键判定：Token/Secret/Key/secret/api_key 后缀直接不返回。
		if strings.HasSuffix(key, "Token") || strings.HasSuffix(key, "Secret") ||
			strings.HasSuffix(key, "Key") || strings.HasSuffix(key, "secret") ||
			strings.HasSuffix(key, "api_key") {
			continue
		}
		raw := common.Interface2String(value)
		if key == webhook.OptionKey {
			raw = string(maskedWebhook)
		}
		items = append(items, gin.H{"key": key, "value": raw})
	}
	common.OptionMapRWMutex.RUnlock()
	sort.Slice(items, func(i, j int) bool {
		return items[i]["key"].(string) < items[j]["key"].(string)
	})
	c.JSON(http.StatusOK, gin.H{"items": items})
}

// GetSystemOptions GET /api/v1/system/options
func GetSystemOptions(c *gin.Context) {
	c.JSON(http.StatusOK, currentSystemOptions())
}

// PutSystemOptions PUT /api/v1/system/options
//
// 未在 body 中出现的键保持不变——避免"只想改熔断阈值"的调用把关键词表清空。
func PutSystemOptions(c *gin.Context) {
	var patch systemOptionsPatch
	if err := c.ShouldBindJSON(&patch); err != nil {
		apierr.BadRequest(c, "invalid json body")
		return
	}
	updates := map[string]string{}
	if patch.CircuitFailureThreshold != nil {
		if *patch.CircuitFailureThreshold <= 0 {
			apierr.Validation(c, "circuit_failure_threshold must be > 0")
			return
		}
		updates[route.OptionCircuitFailureThreshold] = strconv.FormatFloat(*patch.CircuitFailureThreshold, 'f', -1, 64)
	}
	if patch.CircuitOpenSeconds != nil {
		if *patch.CircuitOpenSeconds < 0 || *patch.CircuitOpenSeconds > route.MaxCircuitOpenSeconds {
			apierr.Validation(c, "circuit_open_seconds must be in [0, 604800]")
			return
		}
		updates[route.OptionCircuitOpenSeconds] = strconv.Itoa(*patch.CircuitOpenSeconds)
	}
	if patch.CircuitMaxOpenSeconds != nil {
		if *patch.CircuitMaxOpenSeconds <= 0 || *patch.CircuitMaxOpenSeconds > route.MaxCircuitOpenSeconds {
			apierr.Validation(c, "circuit_max_open_seconds must be in [1, 604800]")
			return
		}
		updates[route.OptionCircuitMaxOpenSeconds] = strconv.Itoa(*patch.CircuitMaxOpenSeconds)
	}
	if patch.CircuitRollingMinSamples != nil {
		if *patch.CircuitRollingMinSamples <= 0 || *patch.CircuitRollingMinSamples > route.MaxCircuitRollingMinSamples {
			apierr.Validation(c, "circuit_rolling_min_samples must be in [1, 20]")
			return
		}
		updates[route.OptionCircuitRollingMinSamples] = strconv.Itoa(*patch.CircuitRollingMinSamples)
	}
	if patch.CircuitRollingFailureRate != nil {
		if *patch.CircuitRollingFailureRate <= 0 || *patch.CircuitRollingFailureRate > 1 {
			apierr.Validation(c, "circuit_rolling_failure_rate must be in (0, 1]")
			return
		}
		updates[route.OptionCircuitRollingFailureRate] = strconv.FormatFloat(*patch.CircuitRollingFailureRate, 'f', -1, 64)
	}
	if patch.CircuitHalfOpenSuccesses != nil {
		if *patch.CircuitHalfOpenSuccesses <= 0 {
			apierr.Validation(c, "circuit_half_open_successes must be > 0")
			return
		}
		updates[route.OptionCircuitHalfOpenSuccesses] = strconv.Itoa(*patch.CircuitHalfOpenSuccesses)
	}
	if patch.CircuitAllowedFails != nil {
		// 按错误类型做**增量**覆盖：只改调用方点名的类型，其余沿用当前生效值。
		// 若整表替换，一次只改 hard_auth 的调用会把其它四类的独立开断条件静默清空。
		allowed := make(map[route.ErrorKind]int)
		for kind, value := range route.CurrentCircuitSettings().AllowedFails {
			allowed[kind] = value
		}
		for kind, value := range *patch.CircuitAllowedFails {
			if !route.IsAllowedFailKind(kind) {
				apierr.Validation(c, "circuit_allowed_fails has unknown error kind: "+kind)
				return
			}
			if value <= 0 {
				apierr.Validation(c, "circuit_allowed_fails."+kind+" must be > 0")
				return
			}
			allowed[route.ErrorKind(kind)] = value
		}
		updates[route.OptionCircuitAllowedFails] = route.EncodeAllowedFails(allowed)
	}
	if patch.RejectStreakThreshold != nil {
		if *patch.RejectStreakThreshold <= 0 || *patch.RejectStreakThreshold > 1000 {
			apierr.Validation(c, "reject_streak_threshold must be in [1, 1000]")
			return
		}
		updates[route.OptionRejectStreakThreshold] = strconv.Itoa(*patch.RejectStreakThreshold)
	}
	if patch.RejectCooldownSeconds != nil {
		if *patch.RejectCooldownSeconds <= 0 || *patch.RejectCooldownSeconds > 86400 {
			apierr.Validation(c, "reject_cooldown_seconds must be in [1, 86400]")
			return
		}
		updates[route.OptionRejectCooldownSeconds] = strconv.Itoa(*patch.RejectCooldownSeconds)
	}
	if patch.UpstreamBurstThreshold != nil {
		if *patch.UpstreamBurstThreshold <= 0 {
			apierr.Validation(c, "upstream_burst_threshold must be > 0")
			return
		}
		updates[route.OptionUpstreamBurstThreshold] = strconv.Itoa(*patch.UpstreamBurstThreshold)
	}
	if patch.UpstreamBurstWindowSeconds != nil {
		if *patch.UpstreamBurstWindowSeconds <= 0 {
			apierr.Validation(c, "upstream_burst_window_seconds must be > 0")
			return
		}
		updates[route.OptionUpstreamBurstWindowSeconds] = strconv.Itoa(*patch.UpstreamBurstWindowSeconds)
	}
	if patch.LogRetentionDays != nil {
		if *patch.LogRetentionDays <= 0 {
			apierr.Validation(c, "log_retention_days must be > 0")
			return
		}
		updates[route.OptionLogRetentionDays] = strconv.Itoa(*patch.LogRetentionDays)
	}
	if patch.ProbeConcurrency != nil {
		if *patch.ProbeConcurrency <= 0 || *patch.ProbeConcurrency > route.MaxProbeConcurrency {
			apierr.Validation(c, "probe_concurrency must be between 1 and "+strconv.Itoa(route.MaxProbeConcurrency))
			return
		}
		updates[route.OptionProbeConcurrency] = strconv.Itoa(*patch.ProbeConcurrency)
	}
	if patch.AutomaticEnableChannel != nil {
		updates["AutomaticEnableChannelEnabled"] = strconv.FormatBool(*patch.AutomaticEnableChannel)
	}
	if patch.AutomaticDisableChannel != nil {
		updates["AutomaticDisableChannelEnabled"] = strconv.FormatBool(*patch.AutomaticDisableChannel)
	}
	if patch.AutomaticDisableKeywords != nil {
		keywords := make([]string, 0, len(*patch.AutomaticDisableKeywords))
		for _, keyword := range *patch.AutomaticDisableKeywords {
			if keyword = strings.TrimSpace(keyword); keyword != "" {
				keywords = append(keywords, keyword)
			}
		}
		updates["AutomaticDisableKeywords"] = strings.Join(keywords, "\n")
	}
	if patch.LaneDefaults != nil {
		encoded, err := encodeLaneDefaults(patch.LaneDefaults)
		if err != nil {
			// 默认六键是语义校验（四个 > 0、两个 ≥ 0），契约固定为 422（api-spec §6.9）。
			apierr.Unprocessable(c, apierr.CodeValidationFailed, err.Error())
			return
		}
		updates[model.OptionLaneDefaults] = encoded
	}
	if patch.AllowPrivateUpstream != nil {
		updates[netguard.OptionAllowPrivateUpstream] = strconv.FormatBool(*patch.AllowPrivateUpstream)
	}
	if len(updates) == 0 {
		apierr.Validation(c, "no updatable field provided")
		return
	}
	if dryRun(c) {
		// 留 dry_run=true 的审计痕迹（§2.6 审计字段含 dry_run）
		writeAudit(c, "update", "system_options", "system_options")
		c.JSON(http.StatusOK, gin.H{"dry_run": true, "valid": true, "diff": gin.H{"system_options": gin.H{"update": sortedKeys(updates)}}})
		return
	}
	before := currentSystemOptions()
	// 多键补丁必须原子：逐键 UpdateOption 中途失败会留下"改了一半"的选项集，
	// 运行态随之短暂看到混合配置（M4 T4.4）。UpdateOptionsBulk 在单事务内写库，
	// 提交后一次性刷新 OptionMap；任一键校验/写库失败则整体回滚。
	if err := model.UpdateOptionsBulk(updates); err != nil {
		writeAPIError(c, err)
		return
	}
	writeAudit(c, "update", "system_options", "system_options", before, currentSystemOptions())
	GetSystemOptions(c)
}

func sortedKeys(m map[string]string) []string {
	out := make([]string, 0, len(m))
	for key := range m {
		out = append(out, key)
	}
	sort.Strings(out)
	return out
}
