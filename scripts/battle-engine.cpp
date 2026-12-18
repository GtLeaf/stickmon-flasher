// 主站只给双方提交“攻击”。选招、先手、伤害与替补入场均走掌机的引擎。
#include "game/NearbyBattle.h"
#include "game/GameRandom.h"
using namespace NearbyBattle;

static uint8_t bytes[RESULT_BYTES];
static Engine engine;
extern "C" uint8_t* buffer() { return bytes; }

extern "C" int startBattle(uint32_t seed) {
    GameRandom::seed(seed);
    Roster a, b;
    return decodeRoster(bytes, ROSTER_BYTES, a) &&
           decodeRoster(bytes + ROSTER_BYTES, ROSTER_BYTES, b) &&
           engine.begin(a, b);
}
extern "C" int nextTurn() {
    TurnResult result;
    if (!engine.resolve(Command::ATTACK, Command::ATTACK, result)) return 0;
    return encodeResult(result, bytes, sizeof(bytes));
}
