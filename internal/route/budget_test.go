package route

import (
	"context"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
)

// ADR 0016 D5：预算不足以覆盖重试间隔时，等待必须被截断，不能挂到配置值。
func TestWaitRetryClampsDelayToBudget(t *testing.T) {
	resolved := testRoute(t, "lane-budget-clamp", 1, 2)
	state := NewState(resolved)
	state.mu.Lock()
	state.order = []int{0}
	state.budgetDeadlineMs = nowMs() + 40
	state.mu.Unlock()

	start := time.Now()
	ok := state.WaitRetry(context.Background(), time.Hour)
	elapsed := time.Since(start)

	assert.True(t, ok, "预算被截断后仍应继续下一轮，由 Next 判定 504")
	assert.Less(t, elapsed, time.Second, "不得真的等待一小时")
	assert.Nil(t, state.AbortError(), "截断等待本身不是预算到期")
}

// 预算已经到期时，WaitRetry 立即返回 false 并写入 504 中止错误。
func TestWaitRetryExpiredBudgetAborts(t *testing.T) {
	resolved := testRoute(t, "lane-budget-expired", 1, 2)
	state := NewState(resolved)
	state.mu.Lock()
	state.order = []int{0}
	state.budgetDeadlineMs = nowMs() - 1
	state.mu.Unlock()

	ok := state.WaitRetry(context.Background(), time.Hour)

	assert.False(t, ok)
	abort := state.AbortError()
	assert.NotNil(t, abort, "预算到期必须能拿到 504 收尾错误")
	assert.Equal(t, string(CodeRequestTimeout), string(abort.GetErrorCode()))
}

// 所有可尝试成员都真实尝试过之后才到期，应交给耗尽判定收敛 503，
// 不能因为预算恰好到期就变成 504（1 成员与多成员车道同码）。
func TestBudgetExhaustedRequiresUntriedEligibleMember(t *testing.T) {
	resolved := testRoute(t, "lane-budget-exhaustion", 2, 2)
	state := NewState(resolved)
	state.mu.Lock()
	state.order = []int{0, 1}
	state.attempts[0] = state.budgetFor(0)
	state.attempts[1] = state.budgetFor(1)
	state.budgetAborted = true
	state.mu.Unlock()

	assert.False(t, state.Exhaustion().BudgetExhausted,
		"全部成员都试过：应是 503 而不是 504")

	state.mu.Lock()
	state.attempts[1] = 0
	state.mu.Unlock()

	assert.True(t, state.Exhaustion().BudgetExhausted,
		"还有本可尝试的成员：预算到期是 504")
}
