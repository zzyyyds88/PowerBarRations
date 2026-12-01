// Package webhook 实现运行态事件的出站 webhook 推送
// （design-v1 §16.10，api-spec §5.8，/doc 手册 §5）。
//
// 职责边界：PBR 只定义推送契约并投递；接收方的验签、路由、呈现由消费方
// 自行实现，本包不含任何针对特定接收端的集成。
//
// 事件流：internal/events 的共享事件总线（路由、渠道与上游健康生产者）→ 进程级订阅
// 钩子 → 带缓冲 channel（非阻塞，缓冲满丢弃并计数）→ worker 读配置
// （system/options 键 PBRWebhookTargets，进程内缓存、配置 PUT 即热更新）
// → 对每个 enabled 且命中 events 白名单的 target 独立投递（各自含重试，
// 一个不可达目标不阻塞其他目标或其他事件）。
//
// 投递语义：8s 超时；网络错误与 5xx 按 5s/30s/120s 退避重试 3 次（同一请求体、
// 同一 event_id 与同一签名）；4xx/3xx 是确定性拒绝，不重试；耗尽记
// webhook_deliveries 死信；同一 (target, lane, member, event) 10 分钟窗口只发
// 一条（防风暴）。
package webhook

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/zzyyyds88/PowerBarRations/common"
	"github.com/zzyyyds88/PowerBarRations/internal/events"
	"github.com/zzyyyds88/PowerBarRations/internal/netguard"
	"github.com/zzyyyds88/PowerBarRations/model"
)

// OptionKey 是 webhook 目标配置的 system/options 键，值为 Target 数组的 JSON
// （design-v1 §16.10）。写入只经管理面 PUT /api/webhooks（校验后落库）。
const OptionKey = "PBRWebhookTargets"

// Target 一个投递目标。
type Target struct {
	Name    string `json:"name"`
	URL     string `json:"url"`
	Secret  string `json:"secret"`
	Enabled bool   `json:"enabled"`
	// Events 事件类型白名单；空 = 全部（api-spec §5.8）。
	Events []string `json:"events"`
}

// allowedEventTypes 事件类型白名单取值域（api-spec §5.8）。
var allowedEventTypes = func() map[string]bool {
	allowed := make(map[string]bool)
	for _, eventType := range events.SupportedEventTypes() {
		allowed[eventType] = true
	}
	return allowed
}()

// URLValidationError 是目标 URL 未通过出站地址校验（scheme/host/内网目标）的错误。
// 管理面据此返回稳定 error.code=invalid_webhook_url，其余校验错误仍是
// validation_failed（M4 T4.2）。
type URLValidationError struct {
	Index int
	Err   *netguard.Error
}

func (e *URLValidationError) Error() string {
	return fmt.Sprintf("targets[%d].url: %s", e.Index, e.Err.Error())
}

func (e *URLValidationError) Unwrap() error { return e.Err }

// ValidateTargets 校验目标列表：name 非空且唯一、url 必须通过出站地址校验、
// events 取值必须在白名单内。URL 失败返回 *URLValidationError，其余返回普通人读错误。
func ValidateTargets(targets []Target) error {
	seen := map[string]bool{}
	allowPrivate := netguard.AllowPrivateUpstream()
	for i := range targets {
		t := &targets[i]
		t.Name = strings.TrimSpace(t.Name)
		t.URL = strings.TrimSpace(t.URL)
		if t.Name == "" {
			return fmt.Errorf("targets[%d].name is required", i)
		}
		if seen[t.Name] {
			return fmt.Errorf("targets[%d].name %q is duplicated", i, t.Name)
		}
		seen[t.Name] = true
		if guardErr := netguard.ValidateUpstreamURL(t.URL, allowPrivate); guardErr != nil {
			return &URLValidationError{Index: i, Err: guardErr}
		}
		for j, ev := range t.Events {
			t.Events[j] = strings.TrimSpace(ev)
			if !allowedEventTypes[t.Events[j]] {
				return fmt.Errorf("targets[%d].events[%d] %q is not a supported event type", i, j, ev)
			}
		}
	}
	return nil
}

// MaskSecret secret 回显掩码（api-spec §5.8）：`****` + 末 4 位；不足 8 字符
// 全掩码；空串原样返回空串。
func MaskSecret(secret string) string {
	if secret == "" {
		return ""
	}
	if len(secret) < 8 {
		return "****"
	}
	return "****" + secret[len(secret)-4:]
}

// MaskedTargets 返回 secret 已掩码的副本，供所有管理面只读回显使用。
// 调用方不得把掩码值写回配置（写入口只接受 /api/webhooks 的明文/留空语义）。
func MaskedTargets(targets []Target) []Target {
	out := make([]Target, 0, len(targets))
	for _, target := range targets {
		target.Secret = MaskSecret(target.Secret)
		// Events 来自全局配置缓存：拷贝切片，避免调用方 append 污染运行态。
		target.Events = slices.Clone(target.Events)
		if target.Events == nil {
			target.Events = []string{}
		}
		out = append(out, target)
	}
	return out
}

// configLoader 抽出来供测试注入；生产实现读 common.OptionMap。
var configLoader = func() string {
	common.OptionMapRWMutex.RLock()
	defer common.OptionMapRWMutex.RUnlock()
	return common.OptionMap[OptionKey]
}

// configCache 缓存解析结果：appendEvent 高频触发时不能每次都做 JSON 解析。
// 以原始字符串为键，配置 PUT 后（UpdateOption 同步内存）下一次读取即生效。
var configCache struct {
	mu      sync.Mutex
	raw     string
	targets []Target
}

// CurrentTargets 读取当前生效的目标配置（带缓存；调用方只读不改）。
func CurrentTargets() []Target {
	raw := configLoader()
	configCache.mu.Lock()
	defer configCache.mu.Unlock()
	if raw != configCache.raw {
		configCache.targets = parseTargets(raw)
		configCache.raw = raw
	}
	return configCache.targets
}

func parseTargets(raw string) []Target {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil
	}
	var targets []Target
	if err := json.Unmarshal([]byte(raw), &targets); err != nil {
		common.SysError("[pbr] webhook: invalid " + OptionKey + " config, ignoring: " + err.Error())
		return nil
	}
	return targets
}

// --- 请求体与签名（api-spec §5.8 的请求体与验签契约） ---

// webhookEvent 事件对象；ts 为毫秒时间戳，member 形如 channelId:upstreamModel。
type webhookEvent struct {
	Ts     int64  `json:"ts"`
	Type   string `json:"type"`
	Lane   string `json:"lane,omitempty"`
	Member string `json:"member"`
	Detail string `json:"detail,omitempty"`
}

// webhookPayload 外层请求体；type 固定 "pbr"，text 为人类可读摘要。
//
// EventId 是同一事件所有重试共享的幂等键（请求体与 X-Webhook-Id 头一致），
// 接收方据此去重：网络层重试可能让接收方收到重复请求（第一次已处理但响应
// 丢失），没有稳定的 event_id 消费方无法分辨。
type webhookPayload struct {
	Type    string       `json:"type"`
	Text    string       `json:"text"`
	EventId string       `json:"event_id"`
	Event   webhookEvent `json:"event"`
}

// eventTitles 事件类型的中文摘要（/doc §5.2 文案）。
var eventTitles = map[string]string{
	events.EventCircuitOpen:     "熔断打开",
	events.EventCircuitHalfOpen: "半开探测开始",
	events.EventCircuitClosed:   "熔断恢复",
	events.EventCooldown:        "进入冷却",
	events.EventMemberRecovered: "成员恢复",
	events.EventLaneUnavailable: "车道不可用",
	events.EventLaneRecovered:   "车道恢复",
	events.EventReset:           "熔断与冷却已清空",
	events.EventSkip:            "成员跳过",
	events.EventChannelDisabled: "渠道禁用",
	events.EventChannelEnabled:  "渠道启用",
	events.EventChannelDeleted:  "渠道删除",
	events.EventUpstreamBurst:   "上游错误爆发",
}

// summaryText 生成 text 摘要：`[PBR] {lane}/{member} {中文摘要}：{detail}`；
// lane 缺失时退化为 `[PBR] {member} ...`，member 缺失（车道级事件如 reset）
// 退化为 `[PBR] {lane} ...`（/doc §5.2 示例格式）。
func summaryText(ev events.Event) string {
	title := eventTitles[ev.Type]
	if title == "" {
		title = ev.Type
	}
	subject := ev.Member
	if ev.Member == "" {
		subject = ev.Lane
	} else if ev.Lane != "" {
		subject = ev.Lane + "/" + ev.Member
	}
	switch {
	case subject == "":
		return fmt.Sprintf("[PBR] %s：%s", title, ev.Detail)
	case ev.Detail == "":
		return fmt.Sprintf("[PBR] %s %s", subject, title)
	default:
		return fmt.Sprintf("[PBR] %s %s：%s", subject, title, ev.Detail)
	}
}

// SignPayload 计算 `X-Webhook-Signature-V2`：hex(HMAC-SHA256(secret, "{ts}.{raw_body}"))。
func SignPayload(secret string, ts int64, body []byte) string {
	mac := hmac.New(sha256.New, []byte(secret))
	fmt.Fprintf(mac, "%d.", ts)
	mac.Write(body)
	return hex.EncodeToString(mac.Sum(nil))
}

// --- 投递器 ---

const (
	// deliveryTimeout 单次投递超时（api-spec §5.4）。
	deliveryTimeout = 8 * time.Second
	// maxAttempts 首次 + 3 次重试。
	maxAttempts = 1 + 3
	// eventQueueSize 事件缓冲；满了丢弃并计数（design-v1 §16.10 非阻塞）。
	eventQueueSize = 256
	// stormWindow 同一 (target, lane, member, event) 的合并窗口。
	// 取 10 分钟（原 60 秒）：熔断退避本身就按 60s 起步，60 秒窗口等于
	// 每轮重开都会再发一条告警，正是"持续刷屏"的来源。
	stormWindow = 10 * time.Minute
	// openFlapWindow 同一成员两次"熔断打开"通知之间的最小间隔。
	// 快于该窗口的重开视为同一次抖动，不重复通知；成员需稳定恢复
	// 并保持该窗口后再次熔断才会重新通知。
	openFlapWindow = 30 * time.Minute
	// maxStormEntries 防风暴表的容量上限，超过即做一次过期清扫。
	maxStormEntries = 4096
	// maxErrorLen 落库错误信息的截断长度。
	maxErrorLen = 500
)

// retryDelays 重试退避（5s/30s/120s）；包变量供测试注入短退避。
var retryDelays = []time.Duration{5 * time.Second, 30 * time.Second, 120 * time.Second}

// nowFunc 时钟；供测试注入。
var nowFunc = time.Now

var httpClient = &http.Client{Timeout: deliveryTimeout}

// Result 一次投递的最终结论（test 端点回传给调用方）。
type Result struct {
	Status     string `json:"status"` // success | failed
	HTTPStatus int    `json:"http_status"`
	Error      string `json:"error"`
	Attempts   int    `json:"attempts"`
}

// eventQueue 运行态事件的缓冲队列；Start 时创建。
var eventQueue chan events.Event

// droppedEvents 缓冲满被丢弃的事件计数（排障观测）。
var droppedEvents atomic.Int64

// DroppedEvents 事件缓冲满被丢弃的累计计数（观测出口，进程重启清零；
// 经 GET /api/webhooks/deliveries 响应外层暴露）。
func DroppedEvents() int64 {
	return droppedEvents.Load()
}

// deliverWG 进行中的独立投递 goroutine 计数（含重试）；供测试等待排空。
var deliverWG sync.WaitGroup

// WaitPendingDeliveries 等待全部进行中的独立投递结束（测试与收尾用）。
func WaitPendingDeliveries() {
	deliverWG.Wait()
}

var (
	startOnce sync.Once
)

// Start 注册事件订阅钩子并启动投递 worker；幂等。
// 在 model.InitDB / InitOptionMap 之后调用（worker 读写 options 与投递日志）。
func Start() {
	startOnce.Do(func() {
		eventQueue = make(chan events.Event, eventQueueSize)
		events.SetSubscriber(enqueueEvent)
		go workerLoop()
	})
}

// enqueueEvent 订阅钩子：只收白名单内的运行态事件，非阻塞入队，
// 缓冲满丢弃并计数（绝不阻塞请求路径）。
func enqueueEvent(ev events.Event) {
	if !allowedEventTypes[ev.Type] {
		return
	}
	// 过程信号只留在 health/events 排障面：half_open / skip / member_paced
	// 每个退避周期都会重复，推送出去只会稀释真正的告警（api-spec §5.8）。
	// cooldown / member_recovered 是配对通知（⚠ 进入冷却 → ✅ 成员恢复），不过滤。
	if isDiagnosticEvent(ev.Type) {
		return
	}
	queue := eventQueue
	if queue == nil {
		return
	}
	select {
	case queue <- ev:
	default:
		droppedEvents.Add(1)
	}
}

// isDiagnosticEvent 判断事件是否只用于排障展示、不进入 webhook。
//
// cooldown / member_recovered 不在其中：design-v1 §16.10 与 api-spec §5.8 的
// 配对语义把 `cooldown ↔ member_recovered` 定为合同的一部分，消费方据此做
// ⚠/✅ 配对通知；只推其中一半会让配对永远悬空。半开探测、跳过、限流减速
// 与自适应上限调整仍是过程信号，只留在 health/events。
func isDiagnosticEvent(eventType string) bool {
	switch eventType {
	case events.EventCircuitHalfOpen, events.EventSkip, events.EventMemberPaced, events.EventMemberThrottled, events.EventAdaptiveLimitChanged:
		return true
	default:
		return false
	}
}

func workerLoop() {
	for ev := range eventQueue {
		runSafely(func() { dispatch(ev) })
	}
}

// runSafely worker 单事件隔离 panic：一个坏事件不能杀死投递循环。
func runSafely(fn func()) {
	defer func() {
		if r := recover(); r != nil {
			common.SysError(fmt.Sprintf("[pbr] webhook: dispatch panic recovered: %v", r))
		}
	}()
	fn()
}

// dispatch 把事件投递给所有 enabled 且命中白名单的 target。每个命中
// target 独立 goroutine 投递（含重试）：一个不可达目标的重试（最长约
// 3 分钟）不阻塞其他目标或其他事件的投递。风暴窗口检查保持同步——
// 持锁便宜，且放行后再异步投递，保证同一窗口只出一条。
func dispatch(ev events.Event) {
	for _, target := range CurrentTargets() {
		if !target.Enabled || !targetMatches(target, ev) {
			continue
		}
		if !allowNotify(stormKey(target.Name, ev), target.Name, ev, nowFunc()) {
			continue
		}
		deliverWG.Add(1)
		go func(target Target, ev events.Event) {
			defer deliverWG.Done()
			deliver(target, ev, summaryText(ev))
		}(target, ev)
	}
}

func targetMatches(t Target, ev events.Event) bool {
	if len(t.Events) == 0 {
		return true // 空白名单 = 全部
	}
	for _, evType := range t.Events {
		if evType == ev.Type {
			return true
		}
	}
	return false
}

// --- 通知滞回与防风暴 ---

var (
	stormMu   sync.Mutex
	stormLast = map[string]int64{} // key -> 上次放行的 UnixNano
	// lastOpenNotify 已通知过的熔断打开（key = target|lane|member）。
	// 同一成员在 openFlapWindow 内再次打开不重复通知；收到 circuit_closed
	// 时删除，使"稳定恢复后再次熔断"能重新通知。
	lastOpenNotify = map[string]int64{}
)

func stormKey(target string, ev events.Event) string {
	return target + "\x1f" + ev.Lane + "\x1f" + ev.Member + "\x1f" + ev.Type
}

func memberNotifyKey(target string, ev events.Event) string {
	return target + "\x1f" + ev.Lane + "\x1f" + ev.Member
}

// allowNotify 统一的门禁：排障事件直接拒绝；circuit_open 做 30 分钟滞回；
// circuit_closed 只在对应 open 曾被通知时放行；其余事件（含 cooldown /
// member_recovered 的配对通知）按 10 分钟窗口合并。
func allowNotify(key, target string, ev events.Event, now time.Time) bool {
	if isDiagnosticEvent(ev.Type) {
		return false
	}
	stormMu.Lock()
	defer stormMu.Unlock()

	if ev.Type == events.EventCircuitOpen {
		mkey := memberNotifyKey(target, ev)
		if last, ok := lastOpenNotify[mkey]; ok && now.UnixNano()-last < int64(openFlapWindow) {
			return false
		}
		if len(lastOpenNotify) >= maxStormEntries {
			cutoff := now.Add(-openFlapWindow).UnixNano()
			for k, ts := range lastOpenNotify {
				if ts <= cutoff {
					delete(lastOpenNotify, k)
				}
			}
		}
		lastOpenNotify[mkey] = now.UnixNano()
		return true
	}
	if ev.Type == events.EventCircuitClosed {
		mkey := memberNotifyKey(target, ev)
		if _, ok := lastOpenNotify[mkey]; !ok {
			// 没通知过"打开"，就不单独发"恢复"（避免恢复消息凭空出现）。
			return false
		}
		delete(lastOpenNotify, mkey)
	}

	cutoff := now.Add(-stormWindow).UnixNano()
	if len(stormLast) >= maxStormEntries {
		for k, ts := range stormLast {
			if ts <= cutoff {
				delete(stormLast, k)
			}
		}
	}
	if last, ok := stormLast[key]; ok && last > cutoff {
		return false
	}
	stormLast[key] = now.UnixNano()
	return true
}

// --- 单目标投递（含重试与死信） ---

// deliver 向 target 投递事件：请求体 marshal 一次，event_id、时间戳与签名只算
// 一次（重试复用同一请求体、同一 event_id 与同一签名，api-spec §5.4）。每次
// 投递的最终结果（含死信）落 webhook_deliveries。
//
// 重试策略：只有网络错误与 5xx 重试（上游临时故障）。4xx/3xx 是确定性拒绝
// ——重试同一请求只会得到同样结果，还会放大对端压力，因此立即记为失败。
func deliver(target Target, ev events.Event, text string) Result {
	eventID := newEventID()
	payload := webhookPayload{
		Type:    "pbr",
		Text:    text,
		EventId: eventID,
		Event: webhookEvent{
			Ts:     ev.Ts,
			Type:   ev.Type,
			Lane:   ev.Lane,
			Member: ev.Member,
			Detail: ev.Detail,
		},
	}
	body, err := json.Marshal(payload)
	if err != nil { // 结构固定，理论不可达；防御性兜底
		result := Result{Status: "failed", Error: "marshal payload: " + err.Error(), Attempts: 0}
		return result
	}
	ts := nowFunc().Unix()
	signature := SignPayload(target.Secret, ts, body)

	var lastStatus int
	var lastErr string
	attempts := 0
	for attempt := 1; attempt <= maxAttempts; attempt++ {
		if attempt > 1 {
			time.Sleep(retryDelays[attempt-2])
		}
		status, err := postWebhook(target, body, ts, signature, eventID)
		attempts = attempt
		if err == nil && status >= 200 && status < 300 {
			result := Result{Status: "success", HTTPStatus: status, Attempts: attempt}
			recordDelivery(ev, target, result)
			return result
		}
		if err != nil {
			// 传输层失败（连接拒绝、超时、DNS 等）通常是暂时的，继续重试。
			lastStatus = status
			lastErr = err.Error()
			continue
		}
		lastStatus = status
		lastErr = fmt.Sprintf("unexpected status %d", status)
		if status < 500 {
			// 4xx（含 3xx）：确定性拒绝，不重试。
			break
		}
	}
	result := Result{Status: "failed", HTTPStatus: lastStatus, Error: clampError(lastErr), Attempts: attempts}
	recordDelivery(ev, target, result)
	return result
}

// newEventID 生成同一事件跨重试稳定的幂等键。
func newEventID() string {
	return strconv.FormatInt(nowFunc().UnixNano(), 36) + "-" + common.GetRandomString(12)
}

// postWebhook 发一次投递请求；传输层失败返回 (0, err)，其余返回状态码
// （非 2xx 不是 error，由调用方按状态码决定是否重试）。
func postWebhook(target Target, body []byte, ts int64, signature, eventID string) (int, error) {
	req, err := http.NewRequest(http.MethodPost, target.URL, bytes.NewReader(body))
	if err != nil {
		return 0, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Webhook-Timestamp", strconv.FormatInt(ts, 10))
	req.Header.Set("X-Webhook-Signature-V2", signature)
	req.Header.Set("X-Webhook-Id", eventID)
	resp, err := httpClient.Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	return resp.StatusCode, nil
}

// clampError 投递错误会落 webhook_deliveries 并经管理面回显；transport 错误
// 带目标 URL（可能含 query token），先脱敏再按 UTF-8 边界截断。
func clampError(msg string) string {
	return common.TruncateUTF8(common.MaskSensitiveInfo(msg), maxErrorLen)
}

// recordDelivery 投递结论落库（含重试耗尽的死信与测试投递）。
func recordDelivery(ev events.Event, target Target, result Result) {
	entry := &model.WebhookDelivery{
		Ts:         nowFunc().Unix(),
		Target:     target.Name,
		EventType:  ev.Type,
		Lane:       ev.Lane,
		Member:     ev.Member,
		Status:     result.Status,
		HTTPStatus: result.HTTPStatus,
		Error:      result.Error,
		Attempt:    result.Attempts,
	}
	if err := model.InsertWebhookDelivery(entry); err != nil {
		common.SysError("[pbr] webhook: failed to record delivery: " + err.Error())
	}
}

// --- 测试投递（POST /api/webhooks/test 的实现） ---

// DeliverTest 向 target 同步发送一条测试事件（event.type = circuit_open，
// text 标注"测试事件"），同步等待最终结果（含重试）。测试投递是显式人工
// 动作，不走防风暴窗口，但同样落投递日志。
func DeliverTest(target Target) Result {
	ev := events.Event{
		Ts:     nowFunc().UnixMilli(),
		Type:   events.EventCircuitOpen,
		Detail: "manual_test",
	}
	text := fmt.Sprintf("[PBR] 测试事件：target=%s 配置验证", target.Name)
	return deliver(target, ev, text)
}
