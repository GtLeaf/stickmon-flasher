// 用掌机共用的规则生成主站允许登记的精灵和招式。
#include "game/BattleRegistration.h"
#include <cstdio>

int main() {
    printf("%d\n",NearbyBattle::BATTLE_LEVEL);
    for (unsigned n=0; n<Game::NATURE_COUNT; ++n)
        printf("nature\t%s\t%u\t%u\n",natureName(n),unsigned(natureBoostStat(n)),unsigned(natureLowerStat(n)));
    for (unsigned i=0; i<speciesCount(); ++i) {
        const auto& s = speciesTable()[i];
        if (BattleRegistration::restricted(s.id)) continue;
        const auto basic = basicMoveIdForSpecies(s);
        const auto& b = s.stats;
        printf("%d\t%s\t%s,%s\t%d\t%d,%d,%d,%d,%d,%d\t%d\t%s",s.id,s.name,typeName(s.type1),s.type2==TypeId::NONE?"":typeName(s.type2),int(abilityForSpecies(s)),
               b.hp,b.atk,b.def,b.spa,b.spd,b.spe,basic,findMove(basic)->name);
        for (unsigned move=1; move<=65535; ++move) {
            if (isMoveBattleSupported(move) && canRetainSpecialMove(s,move,Game::LEVEL_MAX))
                printf("\t%u\t%s",move,findMove(move)->name);
        }
        puts("");
    }
}
