package controller

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"runtime/debug"
	"strconv"
	"strings"
	"time"

	"github.com/zzyyyds88/PowerBarRations/common"
	"github.com/zzyyyds88/PowerBarRations/constant"
	"github.com/zzyyyds88/PowerBarRations/internal/gateway"
	"github.com/zzyyyds88/PowerBarRations/internal/metrics"
	"github.com/zzyyyds88/PowerBarRations/internal/privacy/redact"
	pbrroute "github.com/zzyyyds88/PowerBarRations/internal/route"
	"github.com/zzyyyds88/PowerBarRations/logger"
	"github.com/zzyyyds88/PowerBarRations/middleware"
	"github.com/zzyyyds88/PowerBarRations/model"
	perfmetrics "github.com/zzyyyds88/PowerBarRations/pkg/perf_metrics"
	"github.com/zzyyyds88/PowerBarRations/relay"
	relaycommon "github.com/zzyyyds88/PowerBarRations/relay/common"
	relayconstant "github.com/zzyyyds88/PowerBarRations/relay/constant"
	"github.com/zzyyyds88/PowerBarRations/relay/helper"
	"github.com/zzyyyds88/PowerBarRations/relaykit/dto"
	"github.com/zzyyyds88/PowerBarRations/relaykit/types"
	"github.com/zzyyyds88/PowerBarRations/service"
	"github.com/zzyyyds88/PowerBarRations/setting"

	"github.com/samber/lo"

	"github.com/gin-gonic/gin"
	"github.com/gorilla/websocket"
)

// maskedClientMessage 生成客户端可见的错误文案：上游错误体可能回显 key/URL，
// 必须先走 MaskSensitiveError（优先使用已脱敏的 displayMessage），再加请求 id。
func maskedClientMessage(err *types.NewAPIError, requestID string) string {
	return common.MessageWithRequestId(err.MaskSensitiveError(), requestID)
}

// maskedErrorSummary 生成日志/管理面错误摘要：先做密钥级掩码与隐私引擎的
// secret scrubbing，再按统一上限做 UTF-8 安全截断。上游错误体可能回显凭据
// 乃至请求片段，只做 token 掩码不足以落库（ADR 0016 D4）。
func maskedErrorSummary(msg string) string {
	return common.TruncateUTF8(redact.Scrub(common.MaskSensitiveInfo(msg)), 2048)
}

func relayHandler(c *gin.Context, info *relaycommon.RelayInfo) *types.NewAPIError {
	var err *types.NewAPIError
	switch info.RelayMode {
	case relayconstant.RelayModeImagesGenerations, relayconstant.RelayModeImagesEdits,
		relayconstant.RelayModeImagesVariations:
		err = relay.ImageHelper(c, info)
	case relayconstant.RelayModeModerations:
		// 独立 relay mode（design-v1 §4）：透传响应体，不按 chat completion
		// 解析/重写，也不产生 chat usage。
		err = relay.ModerationsHelper(c, info)
	case relayconstant.RelayModeAudioSpeech:
		fallthrough
	case relayconstant.RelayModeAudioTranslation:
		fallthrough
	case relayconstant.RelayModeAudioTranscription:
		err = relay.AudioHelper(c, info)
	case relayconstant.RelayModeRerank:
		err = relay.RerankHelper(c, info)
	case relayconstant.RelayModeEmbeddings:
		err = relay.EmbeddingHelper(c, info)
	case relayconstant.RelayModeResponses, relayconstant.RelayModeResponsesCompact:
		err = relay.ResponsesHelper(c, info)
	case relayconstant.RelayModeAlphaSearch:
		err = relay.AlphaSearchHelper(c, info)
	default:
		err = relay.TextHelper(c, info)
	}
	return err
}

func geminiRelayHandler(c *gin.Context, info *relaycommon.RelayInfo) *types.NewAPIError {
	var err *types.NewAPIError
	if strings.Contains(c.Request.URL.Path, "embed") {
		err = relay.GeminiEmbeddingHandler(c, info)
	} else {
		err = relay.GeminiHelper(c, info)
	}
	return err
}

func Relay(c *gin.Context, relayFormat types.RelayFormat) {
	// 请求资源清理必须是 Relay 注册的第一个 defer：WebSocket 升级、隐私准备、
	// 日志/指标 panic 等任何早期出口都不能绕过 probe、admission、State 与
	// client-key lease 的统一收口。正常尝试仍按真实 outcome 提前释放 ticket，
	// 这里只兜底剩余资源（neutral）。
	defer middleware.ReleasePBRRequestResources(c)

	requestId := c.GetString(common.RequestIdKey)
	//group := common.GetContextKeyString(c, constant.ContextKeyUsingGroup)
	//originalModel := common.GetContextKeyString(c, constant.ContextKeyOriginalModel)

	var (
		newAPIError *types.NewAPIError
		ws          *websocket.Conn
		privacyDone func()
	)

	// The restoring writer must finish after every response byte, including
	// the deferred error handler's JSON. This defer is registered first, so
	// it runs last (privacy-spec §6.2).
	defer func() {
		if privacyDone != nil {
			privacyDone()
		}
	}()

	if relayFormat == types.RelayFormatOpenAIRealtime {
		var err error
		ws, err = upgrader.Upgrade(c.Writer, c.Request, nil)
		if err != nil {
			// 资源由 Relay 入口注册的统一 defer 释放；这里只负责协议错误响应。
			helper.WssError(c, ws, types.NewError(err, types.ErrorCodeGetChannelFailed, types.ErrOptionWithSkipRetry()).ToOpenAIError())
			return
		}
		defer ws.Close()
	}

	// PBR 元数据日志：唯一写入点。注册得比响应写出更早，因此最后执行——
	// 此时结果、尝试链、响应状态都已确定（design-v1 §8）。
	pbrLogStarted := time.Now()
	defer func() {
		// 日志/统计可能是慢 DB 操作；请求槽位、探活租约与客户端密钥租约
		// 不应被同步日志额外持有。入口 defer 仍保留作 panic/早期出口兜底。
		middleware.ReleasePBRRequestResources(c)
		carrier := model.GetPBRLogCarrier(c)
		if carrier == nil {
			return
		}
		carrier.Success = newAPIError == nil
		carrier.HTTPStatus = http.StatusOK
		if newAPIError != nil {
			// 已提交（至少一个内容帧已写给客户端）：传输层是 200，不能再改写成
			// 错误状态；日志仍记本次失败与分类（ADR 0013 / routing-spec §4.3）。
			if helper.StreamCommitted(c) {
				carrier.HTTPStatus = http.StatusOK
			} else if pbrroute.Classify(newAPIError) == pbrroute.KindCanceled {
				carrier.HTTPStatus = 499
			} else {
				carrier.HTTPStatus = newAPIError.StatusCode
			}
			carrier.ErrorKind = string(pbrroute.Classify(newAPIError))
			if pbrroute.IsLocalThrottle(newAPIError) {
				// local_throttle 不是成员失败分类（Classify 会按 429 归 soft_rate_limit），
				// 日志与看板必须看到"本地准入拒绝"这个独立原因（routing-spec §3.2）。
				carrier.ErrorKind = string(pbrroute.KindLocalThrottle)
			}
			// 用基座的脱敏版本：上游错误体可能回显凭据，而 error_summary 会经 API 原样返回
			carrier.ErrorSummary = newAPIError.MaskSensitiveErrorWithStatusCode()
		} else if msg := common.GetContextKeyString(c, constant.ContextKeyPBRStreamReject); msg != "" {
			// 提交后才收到的流内 error 帧（routing-spec §4.3/§4.4）：传输层如实记成功
			// （客户端确实拿到了 200 流），但把失败标记补上，使这类此前完全不可见的
			// 失败可被检索与统计。上游帧可能回显凭据，先脱敏再按 UTF-8 边界截断。
			carrier.ErrorKind = string(pbrroute.KindUpstreamReject)
			carrier.ErrorSummary = maskedErrorSummary(msg)
		}
		if pbrState := pbrroute.From(c); pbrState != nil {
			// 失败尝试来自运行态历史，最后一次成功由这里补齐，形成完整链。
			// 历史→日志的字段映射只有一处实现（route.State.LogAttempts），
			// 避免中间件快抛路径与这里各写一份、字段悄悄漂移。
			if newAPIError != nil {
				// 已提交后的流内错误/超时不会再进 Next：收尾补记这次尝试，
				// 否则 attempts 里只有跳过记录、看不到真正服务的成员（§9）。
				pbrState.RecordFinalFailure(newAPIError)
			}
			attempts := pbrState.LogAttempts()
			if newAPIError == nil {
				// 成功尝试的 member 标签必须与失败尝试同口径（channel/成员所选模型），
				// 不能换成映射后的上游真名，否则同一条 attempts 链里同一成员前后不一致。
				successModel := carrier.MemberModel
				if successModel == "" {
					successModel = carrier.UpstreamModel
				}
				success := pbrState.SuccessAttempt(carrier.ChannelName + "/" + successModel)
				attempts = append(attempts, model.PBRAttempt{
					AttemptNum: len(attempts) + 1,
					Member:     success.Member,
					Status:     success.Status,
					DurationMs: success.DurationMs,
					WaitMs:     success.WaitMs,
				})
			}
			carrier.Attempts = attempts
			carrier.TotalAttempts = model.CountUpstreamAttempts(attempts)
		}
		if carrier.TotalMs == 0 {
			carrier.TotalMs = time.Since(pbrLogStarted).Milliseconds()
			if carrier.StartedAtMs > 0 {
				carrier.TotalMs = time.Now().UnixMilli() - carrier.StartedAtMs
			}
		}
		// 首字耗时：由流式写入口在**第一帧数据**写出时打点（relay/helper.MarkFirstByte）。
		// 非流式请求没有这个点，保持 0——渠道状态页据此只对流式样本计算输出速度。
		if carrier.TTFTMs == 0 {
			carrier.TTFTMs = int64(common.GetContextKeyInt(c, constant.ContextKeyPBRTTFTMs))
		}
		// 指标与日志同点同源（design-v1 §8、api-spec §5.1）：只读同一份载体，
		// 不重新推导，保证 pbr_requests_total 与 request_logs 的口径一致。
		observeRequestMetrics(carrier)
		model.WritePBRLog(c)
	}()

	defer func() {
		if newAPIError != nil {
			// 失败/503 收尾不得残留 X-Served-By：它描述"实际成功服务的成员"，
			// 只有成功响应才应保留（design-v1 §4.1）。任何重试过程中最后选中的
			// 成员都不能代表"本次请求被谁服务"。
			middleware.ClearServedByHeader(c)
			if helper.StreamCommitted(c) {
				// 已提交：响应头与内容帧都已写出，不能再追加错误 JSON（会把正常
				// 的 200 流截成坏流）。只记真实失败，状态码保持 200（ADR 0013）。
				logger.LogError(c, fmt.Sprintf("relay error after response committed: %s", common.MaskedLogPreview(newAPIError.Error())))
				return
			}
			// 对外错误只有一个投影出口（ADR 0016 D2）：分类读原始错误，
			// 状态码、错误码与文案由 gateway.Project 决定。
			kind := pbrroute.Classify(newAPIError)
			clientError := gateway.Project(kind, newAPIError)
			if !clientError.IsWriteable() {
				// 客户端已断开：不写响应、不写 499，只留日志（ADR 0016）。
				logger.LogError(c, fmt.Sprintf("relay canceled: %s", common.MaskedLogPreview(newAPIError.Error())))
				c.Abort()
				return
			}
			logger.LogError(c, fmt.Sprintf("relay error: %s", common.MaskedLogPreview(newAPIError.Error())))
			if pbrroute.IsNoAvailable(newAPIError) {
				// 成员链耗尽的固定 body（routing-spec §4.2）：下游 fallback 分类依赖它，
				// 因此不随入站协议改变形状，也不加请求 id 后缀。
				pbrroute.WriteNoAvailableChannel(c, common.GetContextKeyString(c, constant.ContextKeyOriginalModel))
				return
			}
			// 客户端可见文案必须脱敏：上游错误体/URL 可能回显凭据（design-v1 §8）。
			clientError.Message = maskedClientMessage(newAPIError, requestId)
			if relayFormat == types.RelayFormatOpenAIRealtime {
				helper.WssError(c, ws, gateway.OpenAIError(clientError))
				return
			}
			gateway.Write(c, relayFormat, clientError)
		}
	}()

	// 异常兜底：供应商适配器里的一次 panic 不能把请求留成半截响应（design §16.6）。
	// 注册在错误写出 defer 之后 → 先于它执行，能把 panic 变成一条结构化失败。
	defer func() {
		if recovered := recover(); recovered != nil {
			// debug.Stack() 只有函数/文件/行号，不含运行值；recovered 才可能
			// 携带上游 URL/key，因此只对 recovered 脱敏。
			logger.LogError(c, fmt.Sprintf("relay panic: %s\n%s", common.MaskedLogPreview(fmt.Sprint(recovered)), debug.Stack()))
			newAPIError = types.NewError(
				fmt.Errorf("relay panic: %v", recovered),
				types.ErrorCodeBadResponse,
				types.ErrOptionWithStatusCode(http.StatusInternalServerError),
			)
		}
	}()

	// 隐私脱敏（privacy-spec §6）：必须在协议解析前替换 body，后续转换、
	// 用量/上下文解析与上游发送看到的都是占位符；回复由包装 writer 恢复。
	if done, privacyErr := preparePrivacy(c, relayFormat); privacyErr != nil {
		newAPIError = privacyErr
		return
	} else {
		privacyDone = done
	}

	request, err := helper.GetAndValidateRequest(c, relayFormat)
	if err != nil {
		// Map "request body too large" to 413 so clients can handle it correctly
		if common.IsRequestBodyTooLargeError(err) || errors.Is(err, common.ErrRequestBodyTooLarge) {
			newAPIError = types.NewErrorWithStatusCode(err, types.ErrorCodeReadRequestBodyFailed, http.StatusRequestEntityTooLarge, types.ErrOptionWithSkipRetry())
		} else {
			newAPIError = types.NewError(err, types.ErrorCodeInvalidRequest, types.ErrOptionWithStatusCode(http.StatusBadRequest), types.ErrOptionWithSkipRetry())
		}
		return
	}

	// 用量元数据（usage-spec §3–§5）：会话/客户端/上下文只读入站 body，
	// 在协议转换前解析一次；失败只写状态，不影响转发。
	attachUsageMetadata(c, relayFormat)

	relayInfo, err := relaycommon.GenRelayInfo(c, relayFormat, request, ws)
	if err != nil {
		newAPIError = types.NewError(err, types.ErrorCodeGenRelayInfoFailed)
		return
	}
	// GenRelayInfo 已按具体协议解析出权威的流式标记（Gemini URL action、
	// Responses 等），覆盖 PBRServe 阶段从 JSON body 推断的值。
	if carrier := model.GetPBRLogCarrier(c); carrier != nil {
		carrier.IsStream = relayInfo.IsStream
	}

	needSensitiveCheck := setting.ShouldCheckPromptSensitive()
	needCountToken := constant.CountToken
	// Avoid building huge CombineText (strings.Join) when token counting and sensitive check are both disabled.
	var meta *types.TokenCountMeta
	if needSensitiveCheck || needCountToken {
		meta = request.GetTokenCountMeta()
	} else {
		meta = fastTokenCountMetaForPricing(request)
	}

	if needSensitiveCheck && meta != nil {
		contains, words := service.CheckSensitiveText(meta.CombineText)
		if contains {
			logger.LogWarn(c, fmt.Sprintf("user sensitive words detected: %s", strings.Join(words, ", ")))
			newAPIError = types.NewError(err, types.ErrorCodeSensitiveWordsDetected)
			return
		}
	}

	tokens, err := service.EstimateRequestToken(c, meta, relayInfo)
	if err != nil {
		newAPIError = types.NewError(err, types.ErrorCodeCountTokenFailed)
		return
	}

	relayInfo.SetEstimatePromptTokens(tokens)

	// PBR 无额度计费（design-v1 §1.3/G7）：转发路径不做价格折算、预扣费与退款，
	// 错误路径直接使用上游/本地返回的原始错误。

	// PBR 车道是唯一选路入口（routing-spec §1.1）：走到这里必然已由 PBRServe 注入请求态。
	pbrState := pbrroute.From(c)
	if pbrState == nil {
		newAPIError = types.NewError(errors.New("pbr route state missing"), types.ErrorCodeGetChannelFailed, types.ErrOptionWithSkipRetry())
		return
	}
	relayInfo.RetryIndex = 0
	relayInfo.LastError = nil

	// 尝试轮数上界由车道链决定："成员数 × 单成员尝试预算"（routing-spec §3）。
	maxRetry := pbrState.MaxRetriesForLoop()

	for attempt := 0; attempt <= maxRetry; attempt++ {
		relayInfo.RetryIndex = attempt
		channel, channelErr := getChannel(c, relayInfo, pbrState)
		if channelErr != nil {
			logger.LogError(c, common.MaskedLogPreview(channelErr.Error()))
			newAPIError = channelErr
			break
		}
		addUsedChannel(c, channel.Id)

		bodyStorage, bodyErr := common.GetBodyStorage(c)
		if bodyErr != nil {
			// Ensure consistent 413 for oversized bodies even when error occurs later (e.g., retry path)
			if common.IsRequestBodyTooLargeError(bodyErr) || errors.Is(bodyErr, common.ErrRequestBodyTooLarge) {
				newAPIError = types.NewErrorWithStatusCode(bodyErr, types.ErrorCodeReadRequestBodyFailed, http.StatusRequestEntityTooLarge, types.ErrOptionWithSkipRetry())
			} else {
				newAPIError = types.NewErrorWithStatusCode(bodyErr, types.ErrorCodeReadRequestBodyFailed, http.StatusBadRequest, types.ErrOptionWithSkipRetry())
			}
			break
		}
		c.Request.Body = io.NopCloser(bodyStorage)

		switch relayFormat {
		case types.RelayFormatOpenAIRealtime:
			newAPIError = relay.WssHelper(c, relayInfo)
		case types.RelayFormatClaude:
			newAPIError = relay.ClaudeHelper(c, relayInfo)
		case types.RelayFormatGemini:
			newAPIError = geminiRelayHandler(c, relayInfo)
		default:
			newAPIError = relayHandler(c, relayInfo)
		}

		if newAPIError == nil {
			releaseAdmissionTicket(c, newAPIError)
			relayInfo.LastError = nil
			// 上报成功：解除冷却、复位熔断、按需启动亲和（routing-spec §5/§6）。
			pbrState.OnSuccess()
			return
		}
		releaseAdmissionTicket(c, newAPIError)

		relayInfo.LastError = newAPIError
		if carrier := model.GetPBRLogCarrier(c); carrier != nil {
			carrier.Attempts = pbrState.LogAttempts()
			carrier.TotalAttempts = model.CountUpstreamAttempts(carrier.Attempts)
		}

		if helper.StreamCommitted(c) {
			// 已提交：错误原样交给客户端并结束，不换成员、不重试、不二次写
			// （routing-spec §4.3 / ADR 0013）。也不能走 processChannelError 的
			// 自动禁用等副作用——内容已经交付给客户端。
			break
		}

		processChannelError(c, *types.NewChannelError(channel.Id, channel.Type, channel.Name, channel.ChannelInfo.IsMultiKey, common.GetContextKeyString(c, constant.ContextKeyChannelKey), channel.GetAutoBan()), newAPIError, relayInfo)

		if !shouldRetry(c, newAPIError) {
			// 不换人（client_error/canceled）时不会有下一轮；probe 与剩余
			// admission 资源由入口统一 defer 收口。
			break
		}
	}

	useChannel := c.GetStringSlice("use_channel")
	if len(useChannel) > 1 {
		retryLogStr := fmt.Sprintf("重试：%s", strings.Trim(strings.Join(strings.Fields(fmt.Sprint(useChannel)), "->"), "[]"))
		logger.LogInfo(c, retryLogStr)
	}
	if newAPIError != nil {
		sample := perfmetrics.SnapshotRelaySample(relayInfo)
		sample.Success = false
		perfmetrics.RecordRelaySampleAsync(sample)
	}
}

// observeRequestMetrics 把一次模型面请求的终态推给 Prometheus 指标
// （design-v1 §8、api-spec §5.1）。
//
// 与日志同点同源：只读 PBR 日志载体，不重新推导、不查库，保证
// pbr_requests_total 与 request_logs 的计数口径一致。
//
// 已知边界：车道快抛 503（middleware.PBRServe 内直接收尾、不进入 Relay）与
// 鉴权/限流阶段被拒的请求不走这里，因此不计入 requests_total；这是收尾点
// 唯一性的代价，需要覆盖时应在对应中间件另设采样点，而不是复制这套映射。
func observeRequestMetrics(carrier *model.PBRLogCarrier) {
	if carrier == nil {
		return
	}
	observation := metrics.RequestObservation{
		Model:     carrier.RequestModel,
		Lane:      carrier.Lane,
		Channel:   carrier.ChannelName,
		Status:    carrier.HTTPStatus,
		Duration:  durationFromMillis(carrier.TotalMs),
		TTFT:      durationFromMillis(carrier.TTFTMs),
		ErrorKind: carrier.ErrorKind,
	}
	// 请求模型名（车道名）是指标主维度；管理动作等无请求名的路径回退上游真名。
	if observation.Model == "" {
		observation.Model = carrier.UpstreamModel
	}
	if usage := carrier.Usage; usage != nil {
		observation.PromptTokens = usage.PromptTokens
		observation.CompletionTokens = usage.CompletionTokens
		observation.CacheReadTokens = usage.CacheReadTokens
		observation.CacheWriteTokens = usage.CacheWriteTokens
		observation.ReasoningTokens = usage.ReasoningTokens
		observation.Cost = usage.EstimatedCost
	}
	metrics.ObserveRequest(observation)
}

// durationFromMillis 把日志载体的毫秒值转成 time.Duration；<=0 表示未观测。
func durationFromMillis(ms int64) time.Duration {
	if ms <= 0 {
		return 0
	}
	return time.Duration(ms) * time.Millisecond
}

// CountClaudeTokens implements Anthropic's token-counting utility endpoint.
// It deliberately skips upstream generation and billing; callers use this
// endpoint to size prompts before creating a Message.
func CountClaudeTokens(c *gin.Context) {
	request, err := helper.GetAndValidateClaudeRequest(c)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{
			"type": "error",
			"error": gin.H{
				"type":    "invalid_request_error",
				"message": common.MessageWithRequestId(err.Error(), c.GetString(common.RequestIdKey)),
			},
		})
		return
	}

	info := relaycommon.GenRelayInfoClaude(c, request)
	inputTokens, err := service.CountRequestToken(c, request.GetTokenCountMeta(), info)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{
			"type": "error",
			"error": gin.H{
				"type":    "api_error",
				"message": common.MessageWithRequestId(err.Error(), c.GetString(common.RequestIdKey)),
			},
		})
		return
	}

	c.JSON(http.StatusOK, gin.H{"input_tokens": inputTokens})
}

var upgrader = websocket.Upgrader{
	Subprotocols: []string{"realtime"}, // WS 握手支持的协议，如果有使用 Sec-WebSocket-Protocol，则必须在此声明对应的 Protocol TODO add other protocol
	CheckOrigin: func(r *http.Request) bool {
		return true // 允许跨域
	},
}

func addUsedChannel(c *gin.Context, channelId int) {
	useChannel := c.GetStringSlice("use_channel")
	useChannel = append(useChannel, fmt.Sprintf("%d", channelId))
	c.Set("use_channel", useChannel)
}

func fastTokenCountMetaForPricing(request dto.Request) *types.TokenCountMeta {
	if request == nil {
		return &types.TokenCountMeta{}
	}
	meta := &types.TokenCountMeta{
		TokenType: types.TokenTypeTokenizer,
	}
	switch r := request.(type) {
	case *dto.GeneralOpenAIRequest:
		maxCompletionTokens := lo.FromPtrOr(r.MaxCompletionTokens, uint(0))
		maxTokens := lo.FromPtrOr(r.MaxTokens, uint(0))
		if maxCompletionTokens > maxTokens {
			meta.MaxTokens = int(maxCompletionTokens)
		} else {
			meta.MaxTokens = int(maxTokens)
		}
	case *dto.OpenAIResponsesRequest:
		meta.MaxTokens = int(lo.FromPtrOr(r.MaxOutputTokens, uint(0)))
	case *dto.ClaudeRequest:
		meta.MaxTokens = int(lo.FromPtr(r.MaxTokens))
	case *dto.ImageRequest:
		// Pricing for image requests depends on ImagePriceRatio; safe to compute even when CountToken is disabled.
		return r.GetTokenCountMeta()
	default:
		// Best-effort: leave CombineText empty to avoid large allocations.
	}
	return meta
}

func getChannel(c *gin.Context, info *relaycommon.RelayInfo, pbrState *pbrroute.State) (*model.Channel, *types.NewAPIError) {
	// ChannelMeta == nil 表示这是本请求的首次尝试：渠道上下文已由 Distribute 注入，
	// 直接复用，不得再推进成员链（否则首个成员会被跳过）。
	if info.ChannelMeta == nil {
		return channelFromSelectedContext(c), nil
	}
	// 重试选路由车道成员链推进（routing-spec §3）。
	channel, admissionErr, ok := middleware.PBRNextChannel(c, pbrState, info.OriginModelName, info.LastError)
	if admissionErr != nil {
		// 本地准入拒绝（429）：不登记 lane_unavailable、不合成 503。
		if admissionErr.RetryAfterSeconds > 0 {
			c.Header("Retry-After", strconv.Itoa(admissionErr.RetryAfterSeconds))
		}
		return nil, admissionErr
	}
	if !ok {
		return nil, noChannelError(info, pbrState)
	}
	return channel, nil
}

// noChannelError 决定成员链耗尽后的收尾错误：最后一次是 upstream_reject 时
// 原样透传（车道没有停摆，不登记 lane_unavailable）；否则按 §4.2 合成 503
// 并登记车道级停摆事件。
func noChannelError(info *relaycommon.RelayInfo, state *pbrroute.State) *types.NewAPIError {
	// routing-spec §4.2：只有"真正发起过尝试 + 所有尝试都是 upstream_reject +
	// 没有成员因运行态被跳过"时，才把最后一次上游错误原样返回客户端。
	// 只看 LastError 会把"成员超时/冷却/跳过后的兜底成员 400"误报成请求不合法，
	// 客户端据此 retryable=false 直接放弃（2026-12-01 实证）。
	if state != nil {
		exhaustion := state.Exhaustion()
		if exhaustion.BudgetExhausted {
			return pbrroute.GatewayBudgetError(info.OriginModelName)
		}
		if exhaustion.Attempted && exhaustion.RejectOnly && !exhaustion.TransientSkipped &&
			info.LastError != nil &&
			pbrroute.Classify(info.LastError) == pbrroute.KindUpstreamReject {
			return info.LastError
		}
	} else if info.LastError != nil &&
		pbrroute.Classify(info.LastError) == pbrroute.KindUpstreamReject {
		// 无请求态（兼容测试/内部入口）：退回旧口径。
		return info.LastError
	}
	// 真正的车道不可用：登记一次车道级事件（同一停摆期只发一次，routing-spec §7）。
	if state != nil {
		state.NoteLaneUnavailable()
	}
	return pbrroute.NoAvailableError(info.OriginModelName)
}

// channelFromSelectedContext 用 Distribute 注入的上下文重建渠道对象。
//
// 只承载日志与自动禁用所需字段；真正的渠道参数（key/base_url/模型名）由
// RelayInfo.InitChannelMeta 从上下文读取。首次尝试复用它是既有语义。
func channelFromSelectedContext(c *gin.Context) *model.Channel {
	autoBanInt := 1
	if !c.GetBool("auto_ban") {
		autoBanInt = 0
	}
	return &model.Channel{
		Id:      c.GetInt("channel_id"),
		Type:    c.GetInt("channel_type"),
		Name:    c.GetString("channel_name"),
		AutoBan: &autoBanInt,
		// 多 key 渠道的首次尝试也必须保留 IsMultiKey：失败时
		// processChannelError 依赖它把禁用收敛到具体 key index，而不是整个渠道。
		ChannelInfo: model.ChannelInfo{
			IsMultiKey: common.GetContextKeyBool(c, constant.ContextKeyChannelIsMultiKey),
		},
	}
}

// releaseAdmissionTicket 归还本次尝试持有的出站准入槽位（幂等）。
// 自适应上限按本次真实结果更新：成功传空 kind，失败传 Classify 结果。
func releaseAdmissionTicket(c *gin.Context, err *types.NewAPIError) {
	ticket := middleware.TakeAdmissionTicket(c)
	if ticket == nil {
		return
	}
	kind := pbrroute.ErrorKind("")
	outcome := pbrroute.AdmissionNeutral
	switch {
	case err == nil:
		outcome = pbrroute.AdmissionSuccess
	case pbrroute.Classify(err) == pbrroute.KindCanceled:
		outcome = pbrroute.AdmissionCanceled
	default:
		outcome = pbrroute.AdmissionFailure
		kind = pbrroute.Classify(err)
	}
	var ttftMs int64
	if common.GetContextKeyInt(c, constant.ContextKeyPBRTTFTMs) > 0 {
		ttftMs = int64(common.GetContextKeyInt(c, constant.ContextKeyPBRTTFTMs))
	}
	ticket.Release(outcome, kind, ttftMs)
}

func shouldRetry(c *gin.Context, openaiErr *types.NewAPIError) bool {
	if openaiErr == nil {
		return false
	}
	// PBR 路由按 routing-spec §4.1 的分类决定是否换人：429/5xx/401 等换人，
	// client_error 与 canceled 不换人、不冷却（避免一个坏请求打冷健康成员）。
	return pbrroute.ShouldSwitchMember(pbrroute.Classify(openaiErr))
}

func processChannelError(c *gin.Context, channelError types.ChannelError, err *types.NewAPIError, relayInfo *relaycommon.RelayInfo) {
	if pbrroute.Classify(err) == pbrroute.KindCanceled {
		return
	}
	logger.LogError(c, fmt.Sprintf("channel error (channel #%d, status code: %d): %s", channelError.ChannelId, err.StatusCode, common.MaskedLogPreview(err.Error())))
	// 不要使用 context 获取渠道信息，异步处理时可能会出现渠道信息不一致的情况。
	if service.ShouldDisableChannel(err) && channelError.AutoBan {
		channelID := channelError.ChannelId
		channelName := channelError.ChannelName
		// 禁用原因会落库并经管理面回显，必须先脱敏（上游错误体可能回显 key）。
		reason := maskedErrorSummary(err.ErrorWithStatusCode())
		keyIndex := -1
		if relayInfo != nil && relayInfo.ChannelMeta != nil && channelError.IsMultiKey {
			keyIndex = relayInfo.ChannelMeta.ChannelMultiKeyIndex
		}
		submitted := common.RelayCtxGo(context.Background(), func() {
			service.DisableChannelAtKeyIndex(channelID, keyIndex, channelName, reason, true)
		})
		if !submitted {
			// 队列饱和时只同步落库，不在请求线程发送邮件/webhook。
			service.DisableChannelAtKeyIndex(channelID, keyIndex, channelName, reason, false)
		}
	}

	if constant.ErrorLogEnabled && types.IsRecordErrorLog(err) {
		// 保存错误日志到mysql中
		userId := c.GetInt("id")
		tokenName := c.GetString("token_name")
		modelName := c.GetString("original_model")
		tokenId := c.GetInt("token_id")
		userGroup := c.GetString("group")
		other := model.NewLogOther()
		if c.Request != nil && c.Request.URL != nil {
			other.SetPublic("request_path", c.Request.URL.Path)
		}
		other.SetPublic("error_type", err.GetErrorType())
		other.SetPublic("error_code", err.GetErrorCode())
		other.SetPublic("status_code", err.StatusCode)
		service.AppendRelayLogAdminInfo(c, relayInfo, other)
		startTime := common.GetContextKeyTime(c, constant.ContextKeyRequestStartTime)
		if startTime.IsZero() {
			startTime = time.Now()
		}
		useTimeSeconds := int(time.Since(startTime).Seconds())
		model.RecordErrorLog(c, userId, channelError.ChannelId, modelName, tokenName, err.MaskSensitiveErrorWithStatusCode(), tokenId, useTimeSeconds, common.GetContextKeyBool(c, constant.ContextKeyIsStream), userGroup, other)
	}

}

func RelayNotImplemented(c *gin.Context) {
	err := types.OpenAIError{
		Message: "API not implemented",
		Type:    "new_api_error",
		Param:   "",
		Code:    "api_not_implemented",
	}
	c.JSON(http.StatusNotImplemented, gin.H{
		"error": err,
	})
}

func RelayNotFound(c *gin.Context) {
	// The web fallback may already have applied static-asset cache headers.
	// A missing API or asset can appear after an upgrade; never cache its 404.
	c.Header("Cache-Control", "no-store, no-cache, must-revalidate, private, max-age=0")
	c.Header("Pragma", "no-cache")
	c.Header("Expires", "0")
	err := types.OpenAIError{
		Message: fmt.Sprintf("Invalid URL (%s %s)", c.Request.Method, c.Request.URL.Path),
		Type:    "invalid_request_error",
		Param:   "",
		Code:    "",
	}
	c.JSON(http.StatusNotFound, gin.H{
		"error": err,
	})
}
