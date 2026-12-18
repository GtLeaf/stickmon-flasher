import { account } from './account-api.mjs';

function portrait(member) {
  const image = new Image(56, 56);
  image.alt = member.name;
  image.src = '/assets/team-icons/' + member.species + '.png';
  return image;
}

function memberDetails(member, battleLevel) {
  const item = document.createElement('li');
  item.innerHTML = '<details><summary><span><strong></strong><p></p></span></summary></details>';
  const details = item.querySelector('details');
  const image = portrait(member);
  image.alt = '';
  item.querySelector('summary').prepend(image);
  item.querySelector('strong').textContent = member.name + ' · Lv.' + member.level;
  item.querySelector('p').textContent = member.moves.join(' / ');
  // 允许旧版主站接口继续展示基本信息。
  if (!member.stats || !member.battleStats || !member.proficiency) {
    item.replaceChildren(...item.querySelector('summary').childNodes);
    return item;
  }
  const nature = document.createElement('p');
  nature.textContent = '性格 · ' + member.natureName;
  const table = document.createElement('table');
  const heading = table.createTHead().insertRow();
  for (const label of ['能力', '原等级', '对战 Lv.' + battleLevel]) {
    const cell = document.createElement('th');
    cell.scope = 'col';
    cell.textContent = label;
    heading.append(cell);
  }
  const body = table.createTBody();
  ['体力上限', '攻击', '防御', '特攻', '特防', '速度'].forEach((label, i) => {
    const row = body.insertRow();
    const key = document.createElement('th');
    key.scope = 'row';
    key.textContent = label;
    row.append(key);
    row.insertCell().textContent = member.stats[i];
    row.insertCell().textContent = member.battleStats[i];
  });
  const moves = document.createElement('dl');
  moves.setAttribute('aria-label', '技能熟练度');
  member.moves.forEach((move, i) => {
    const title = document.createElement('dt');
    const value = document.createElement('dd');
    title.textContent = move;
    value.textContent = '熟练度 ' + member.proficiency[i] + '/100';
    moves.append(title, value);
  });
  details.append(nature, table, moves);
  return item;
}

export function battleTeam(container, dialog, show) {
  const refresh = container.querySelector('button');
  const panel = container.querySelector('.settings');
  async function load() {
    refresh.disabled = true;
    try {
      const { team } = await account('team');
      if (!container.isConnected) return;
      if (!team) {
        panel.innerHTML = '<p>在掌机「电脑 → 对战登记」中选择 4 只精灵，上传后点刷新。</p>';
        return;
      }
      panel.innerHTML = '<button class="squad"><span><strong></strong><small></small></span>' +
        '<span class="portraits"></span><span class="details">查看队伍 ›</span></button>';
      panel.querySelector('strong').textContent = team.name;
      const time = new Date(team.updatedAt).toLocaleString('zh-CN', { dateStyle:'short', timeStyle:'short' });
      panel.querySelector('small').textContent = team.deviceName + ' · ' + time;
      panel.querySelector('.portraits').append(...team.members.map(portrait));
      panel.querySelector('button').onclick = () => details(team);
    } catch (error) {
      if (error.status === 401) return location.replace('/login');
      panel.innerHTML = '<p>队伍加载失败，请刷新重试。</p>';
    } finally {
      refresh.disabled = false;
    }
  }

  function details(team) {
    show('队伍详情', '<div class="team-info"><h3></h3><p class="note"></p><ul></ul>' +
      '<div class="team-actions"><button>修改队名</button><button>撤下队伍</button></div></div>');
    dialog.querySelector('h3').textContent = team.name;
    dialog.querySelector('.note').textContent = '对战时统一为 ' + team.level + ' 级，掌机上的等级保持不变。';
    dialog.querySelector('ul').append(...team.members.map(m => memberDetails(m, team.level)));
    const [rename, withdraw] = dialog.querySelectorAll('.team-actions button');
    rename.onclick = () => edit(team, false);
    withdraw.onclick = () => edit(team, true);
  }

  function edit(team, withdraw) {
    show(withdraw ? '撤下队伍？' : '修改队名', '<form method="post">' + (withdraw ?
      '<p class="note">撤下后可重新上传。掌机里的精灵和存档会保留。</p>' :
      '<label class="input-label">队名<span class="input-box"><input name="name" required maxlength="20" autocomplete="off"></span></label>') +
      '<p role="alert" class="error"></p><button class="go" type="submit">' +
      (withdraw ? '确认撤下' : '保存') + '</button><button class="team-cancel" type="button">取消</button></form>');
    const form = dialog.querySelector('form');
    if (!withdraw) form.elements.name.value = team.name;
    form.querySelector('.team-cancel').onclick = () => details(team);
    form.onsubmit = async event => {
      event.preventDefault();
      event.stopPropagation();
      if (form.getAttribute('aria-busy') === 'true') return;
      form.setAttribute('aria-busy', 'true');
      for (const b of form.querySelectorAll('button')) b.disabled = true;
      try {
        const data = { revision: team.revision };
        if (!withdraw) data.name = form.elements.name.value;
        await account(withdraw ? 'team/withdraw' : 'team/rename', data);
        dialog.close();
        await load();
      } catch (error) {
        if (error.status === 401) return location.replace('/login');
        form.querySelector('.error').textContent = error.status ? error.message : '网络连接失败，请重试';
        if (error.status === 409) await load();
      } finally {
        form.removeAttribute('aria-busy');
        for (const b of form.querySelectorAll('button')) b.disabled = false;
      }
    };
  }
  refresh.onclick = load;
  load();
}
