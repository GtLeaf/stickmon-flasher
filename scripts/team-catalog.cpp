// 用掌机共用的规则生成主站允许登记的精灵和招式。
#include "game/BattleRegistration.h"
#include <cstdio>

int main() {
    printf("%d\n",NearbyBattle::BATTLE_LEVEL);
    for (unsigned i=0; i<speciesCount(); ++i) {
        const auto& s = speciesTable()[i];
        if (BattleRegistration::restricted(s.id)) continue;
        const auto basic = basicMoveIdForSpecies(s);
        printf("%d\t%s\t%d\t%d\t%s",s.id,s.name,int(abilityForSpecies(s)),basic,findMove(basic)->name);
        for (unsigned move=1; move<=65535; ++move) {
            if (isMoveBattleSupported(move) && canRetainSpecialMove(s,move,Game::LEVEL_MAX))
                printf("\t%u\t%s",move,findMove(move)->name);
        }
        puts("");
    }
}
