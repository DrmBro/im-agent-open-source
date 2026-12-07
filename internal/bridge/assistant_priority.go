package bridge

import (
	"context"
	"time"

	"im-agent/internal/diagnostics"
	"im-agent/internal/im"
	"im-agent/internal/store"
)

// 有明确来源的收件单独拉取和分流。定时全量补拉可同时进行，消息 ID 共用同一套去重记录。
func (b *Bridge) syncAssistantPriority(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case msg := <-b.assistant().priority:
			settings, err := b.store.AssistantSettings()
			if err != nil || !settings.Enabled {
				continue
			}
			src, err := b.assistantSource(settings.Connection)
			if err != nil || b.channels[msg.Address.Connection] != src.(im.Adapter) {
				continue
			}
			target, ok := priorityAssistantTarget(settings, msg)
			if !ok {
				b.RunAssistantNow()
				continue
			}
			if err = b.processAssistantTarget(ctx, src, settings, msg.ConversationID, target); err != nil && ctx.Err() == nil {
				b.log.Warn("实时消息分流延后，交给补拉", "error", diagnostics.Error(err))
				b.RunAssistantNow()
			}
		}
	}
}
func priorityAssistantTarget(settings store.AssistantSettings, msg im.Message) (assistantTarget, bool) {
	if msg.ConversationID == "" || msg.Followup {
		return assistantTarget{}, false
	}
	if msg.IsDirect {
		for _, peer := range settings.People {
			if peer.ID == msg.UserID {
				return assistantTarget{"conversation", msg.ConversationID, "direct", peer.ID, peer.Name}, true
			}
		}
		return assistantTarget{}, false
	}
	for _, g := range settings.Groups {
		if g.ID == msg.ConversationID {
			return assistantTarget{"conversation", g.ID, "group", "", g.Name}, true
		}
	}
	// 未关注的群由原有 @ 发现流程取得群名并核验来源。
	return assistantTarget{}, false
}
func (b *Bridge) processAssistantTarget(ctx context.Context, src im.AssistantSource, settings store.AssistantSettings, conv string, target assistantTarget) error {
	day, start := assistantDay(time.Now())
	pullAt := time.Now()
	if _, err := b.pullAssistantTarget(ctx, src, settings, target, start); err != nil {
		return err
	}
	modelAt := time.Now()
	call, err := b.assistantModel(settings)
	if err != nil {
		return err
	}
	feedback, _ := b.store.AssistantFeedback(20)
	if err = b.assistantTriageConversation(ctx, call, assistantPrompt(settings, feedback), conv, day, start); err != nil {
		return err
	}
	b.log.Info("实时收件分流已完成", "pull_ms", modelAt.Sub(pullAt).Milliseconds(), "triage_ms", time.Since(modelAt).Milliseconds())
	rows, err := b.store.OpenAssistantItems(conv, day)
	if err != nil {
		return err
	}
	for _, x := range rows {
		if x.State == "session" && x.ThreadID != "" && x.Queued > 0 && settings.AutoDeliverIdle {
			b.followAssistantThread(ctx, settings, x.ThreadID)
		}
	}
	if settings.AutoSession {
		b.assistantDispatch(ctx, src, day)
	}
	return nil
}
