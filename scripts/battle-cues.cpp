// 从同版固件导出回放用的招式属性和克制提示。只保留能造成直接伤害的克制关系。
#include "game/BattleSystem.h"
#include "game/BattleRegistration.h"
#include <cstdio>
#include <set>

int main() {
    std::set<unsigned> moves;
    for (unsigned i = 0; i < speciesCount(); ++i) {
        const auto& s = speciesTable()[i];
        if (BattleRegistration::restricted(s.id)) continue;
        moves.insert(basicMoveIdForSpecies(s));
        for (unsigned id = 1; id <= 65535; ++id)
            if (isMoveBattleSupported(id) && canRetainSpecialMove(s, id, Game::LEVEL_MAX))
                moves.insert(id);
    }
    puts("// 由 scripts/battle-cues.cpp 生成。每行依次为属性、招式、效果绝佳目标、效果不佳目标。");
    puts("export const cues = [");
    for (int t = 0; t <= int(TypeId::FAIRY) + 1; ++t) {
        const bool freezeDry = t > int(TypeId::FAIRY);
        const auto type = freezeDry ? TypeId::ICE : TypeId(t);
        printf("  ['%s', [", typeName(type));
        bool first = true;
        for (unsigned id : moves) {
            const auto& move = *findMove(id);
            if (type != move.type || bool(move.flags & MOVE_FLAG_FREEZE_DRY) != freezeDry) continue;
            printf("%s%u", first ? "" : ",", id);
            first = false;
        }
        for (bool strong : {true, false}) {
            printf("], [");
            first = true;
            for (unsigned i = 0; i < speciesCount(); ++i) {
                const auto& s = speciesTable()[i];
                if (BattleRegistration::restricted(s.id)) continue;
                auto percent = BattleSystem::typeEffectiveness(type, s.type1, s.type2);
                if (freezeDry && (s.type1 == TypeId::WATER || s.type2 == TypeId::WATER)) percent *= 4;
                if (!percent || percent == 100 || (percent > 100) != strong) continue;
                printf("%s%u", first ? "" : ",", unsigned(s.id));
                first = false;
            }
        }
        puts("]],");
    }
    puts("];");
}
