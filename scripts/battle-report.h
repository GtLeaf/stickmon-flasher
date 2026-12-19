#pragma once
// 只在主站 WASM 构建时读取已结算结果，不改 NearbyBattle 数据包或随机数。
// 下标 -1 表示入场特性，在开场或本回合所有替补上场后播报。
#include "game/BattleActionService.h"

namespace Replay {
using namespace BattleSystem;
extern "C" __attribute__((import_module("replay"), import_name("note")))
void note(int index, const char* tag, int side, int value = 0, int extra = 0);
inline void ability(int index, int side, AbilityId id) {
    if (id != AbilityId::NONE) note(index, "ability", side, int(uintptr_t(abilityName(id))));
}

inline void effects(int index, int actor, const EffectResolution& result, bool endTurn = false) {
    for (int i = 0; i < result.count; ++i) {
        const auto& e = result.outcomes[i];
        // 回合末只作用于自己。威吓、蜕皮由行动方触发，接触/同步等由防守方触发。
        const int target = endTurn || e.target == MoveEffectTarget::ATTACKER ? actor : 1 - actor;
        ability(index, endTurn || index == -1 ? actor : 1 - actor, e.ability);
        using Kind = EffectOutcomeKind;
        switch (e.kind) {
        case Kind::STATUS_APPLIED:
        case Kind::YAWN_SLEEP: note(index, "status", target, int(e.status)); break;
        case Kind::STATUS_FAILED: note(index, "failed", target); break;
        case Kind::CONFUSED: note(index, "confused", target); break;
        case Kind::FLINCHED: break; // 轮到对手行动才播报畏缩。
        case Kind::BOUND: note(index, "bound", target); break;
        case Kind::STAT_CHANGED: note(index, "stat", target, int(e.stat), e.stageDelta); break;
        case Kind::DRAINED: note(index, "drain", target, e.amount); break;
        case Kind::RECOIL: note(index, "recoil", target, e.amount); break;
        case Kind::ABILITY_ACTIVATED:
        case Kind::HEALED:
            if (e.amount) note(index, "heal", target, e.amount);
            break;
        case Kind::CURED: note(index, "cured", target); break;
        case Kind::BIND_CLEARED:
        case Kind::BIND_ENDED: note(index, "unbound", target); break;
        case Kind::YAWNED: note(index, "yawn", target); break;
        case Kind::STATUS_DAMAGE: note(index, "ailment", target, e.amount, int(e.status)); break;
        case Kind::BIND_DAMAGE: note(index, "squeeze", target, e.amount); break;
        }
    }
}

inline void action(int index, int side, const BattleActionService::PendingAction& p) {
    if (p.check.wokeUp) note(index, "wake", side);
    if (p.check.thawed) note(index, "thaw", side);
    if (p.check.confusionEnded) note(index, "clear", side);
    using Reason = ActionBlockReason;
    switch (p.check.blockReason) {
    case Reason::FLINCH: note(index, "flinch", side); return;
    case Reason::SLEEP: note(index, "sleep", side); return;
    case Reason::FREEZE: note(index, "frozen", side); return;
    case Reason::PARALYSIS: note(index, "paralyzed", side); return;
    case Reason::CONFUSION_SELF_HIT: note(index, "selfHit", side); return;
    case Reason::RECHARGE: note(index, "rest", side); return;
    case Reason::MOVE_FAILED: note(index, "failed", side); return;
    case Reason::NONE: break;
    }
    if (p.defenseRaised) note(index, "stat", side, int(BattleStat::DEFENSE), 1);
    const auto& d = p.damage;
    if (d.failed) note(index, "failed", side);
    if (p.result.actualDamage && d.hitCount > 1) note(index, "hits", side, d.hitCount);
    if (!d.absorbed) ability(index, 1 - side, d.activatedAbility);
    if (d.effectiveness != 100 && !d.missed && !d.failed && !d.absorbed)
        note(index, "type", 1 - side, d.effectiveness);
    effects(index, side, p.result.moveEffects);
    effects(index, side, p.result.abilityEffects);
    effects(index, side, p.result.absorbEffects);
    if (p.result.rampageEnded) note(index, "confused", side);
}
} // namespace Replay
