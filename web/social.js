import { icon } from './icons.js';
import { createAvatar } from './avatar.js';

const specs = ['cpu','gpu','memory','motherboard','storage','os'];
const bucket = 'nuse-avatars';
const avatarPath = id => `${id}/avatar.webp`;
const mappedErrors = {
  profile_required:'profileNeeded',
  friend_not_found:'friendNotFound',
  friend_exists:'friendExists',
  share_unavailable:'shareUnavailable',
};

function read(response) {
  if (response.error) {
    throw new Error(mappedErrors[response.error.message] ??
      (response.error.code === '23505' ? 'handleTaken' : 'cloudError'));
  }
  return response.data;
}

export function createSocial({ cloud, session, render, t, esc, button, heading, dialog, notify, confirm, invoke, loadSelection, goAccount }) {
  let profile;
  let friends = [];
  let builds = [];
  let shares = [];
  let visited = null;
  let ownAvatar = '';
  let otherAvatar = '';
  let generation = 0;
  let avatarBusy = false;
  let failed = false;

  function clearAvatar(url) {
    if (url) URL.revokeObjectURL(url);
    return '';
  }
  async function avatarOf(person) {
    if (!person?.avatar_revision) return '';
    const { data } = await cloud.storage.from(bucket).download(avatarPath(person.id));
    return data?.type === 'image/webp' ? URL.createObjectURL(data) : '';
  }

  function clear() {
    generation++;
    profile = undefined;
    friends = []; builds = []; shares = [];
    visited = null;
    failed = false;
    ownAvatar = clearAvatar(ownAvatar);
    otherAvatar = clearAvatar(otherAvatar);
  }

  async function refresh() {
    const user = session()?.user.id;
    if (!cloud || !user) return;
    const request = ++generation;
    try {
      const person = read(await cloud.from('profiles').select().eq('id', user).maybeSingle());
      const [directory, computers, inbox, photo] = person ? await Promise.all([
        cloud.rpc('nuse_friend_directory'),
        cloud.from('pc_builds').select().eq('owner_id', user).order('name'),
        cloud.rpc('nuse_friend_share_list'),
        avatarOf(person),
      ]) : [null,null,null,''];
      if (request !== generation || session()?.user.id !== user) {
        clearAvatar(photo);
        return;
      }
      ownAvatar = clearAvatar(ownAvatar);
      ownAvatar = photo;
      profile = person;
      friends = directory ? read(directory) : [];
      builds = computers ? read(computers) : [];
      shares = inbox ? read(inbox) : [];
      failed = false;
    } catch (error) {
      if (request !== generation) return;
      failed = true;
      throw error;
    } finally {
      if (request === generation) render();
    }
  }

  const action = (id, text, glyph = '', classes = '', value) =>
    button(`social-${id}`, t(text), glyph, classes, value ? `data-id="${esc(value)}"` : '');
  const avatar = (url, person) => `<span class="avatar">${url
    ? `<img src="${esc(url)}" alt="">`
    : icon('account', person ? 26 : 18)}</span>`;
  const waiting = () => failed
    ? `<p class="empty">${t('socialOffline')}</p>${action('refresh','refresh')}`
    : `<p class="empty" role="status">${t('loadingProfile')}</p>`;

  function pcCards(list, owner) {
    if (!list.length) return `<p class="empty">${t('noPc')}</p>`;
    return list.map(pc => `<article class="pc-card"><div class="section-title"><h2>${esc(pc.name)}</h2>
      ${owner ? `<div class="actions"><span class="caption">${t(pc.share_with_friends ? 'pcFriends' : 'pcPrivate')}</span>
        ${action('pc','editPc','','quiet',pc.id)}${action('delete-pc','delete','','quiet danger',pc.id)}</div>` : ''}</div>
      ${specs.some(field => pc[field]) ? `<dl class="specs">${specs.filter(field => pc[field])
        .map(field => `<dt>${t(field)}</dt><dd>${esc(pc[field])}</dd>`).join('')}</dl>` : ''}</article>`).join('');
  }

  function identity(person, photo, controls = '') {
    return `<div class="profile-header">${avatar(photo, person)}<div class="identity">
      <h2>${esc(person.display_name)}</h2><p>@${esc(person.handle)}</p></div><div class="actions">${controls}</div></div>
      ${person.bio ? `<p class="profile-bio">${esc(person.bio)}</p>` : ''}`;
  }

  function account() {
    if (profile === undefined) return waiting();
    if (!profile) return `<section class="section">${action('profile','createProfile','plus','primary')}</section>`;
    const picture = `<input type="file" id="avatar-file" accept="image/png,image/jpeg,image/webp,image/avif,image/gif,image/bmp" hidden>
        <button type="button" data-action="social-photo" ${avatarBusy ? 'disabled' : ''}>${t(avatarBusy ? 'avatarBusy' : 'photo')}</button>
        ${profile.avatar_revision && !avatarBusy ? action('remove-photo','removePhoto','','quiet') : ''}`;
    return `${identity(profile, ownAvatar, action('profile','editProfile') + picture)}
      <section class="section profile-section"><div class="section-title"><h2>${t('hardware')}</h2>
      ${action('pc','addPc','plus','primary')}</div>${pcCards(builds, true)}</section>`;
  }

  function friendRows(list, kind) {
    if (!list.length) return '';
    return `<div class="group">${list.map(friend => `<div class="row">
      <span class="item-icon">${icon('account',15)}</span><span class="item-text">${esc(friend.display_name)} <small>@${esc(friend.handle)}</small></span>
      ${kind === 'accepted'
        ? action('visit','profile','','',friend.profile_id) + action('drop','removeFriend','','quiet',friend.friendship_id)
        : kind === 'outgoing'
          ? action('drop','cancel','','quiet',friend.friendship_id)
          : action('accept','accept','check','primary',friend.friendship_id) + action('drop','decline','','quiet',friend.friendship_id)}
      </div>`).join('')}</div>`;
  }

  function shareRows(incoming) {
    const rows = shares.filter(row => row.incoming === incoming);
    if (!rows.length) return '';
    return `<section class="section"><h2>${t(incoming ? 'inbox' : 'outbox')}</h2><div class="group">
      ${rows.map(row => `<div class="row"><span class="item-icon">${icon('configs',15)}</span>
        <span class="item-text">${esc(row.name)} <small>${t(incoming ? 'sharedBy' : 'sharedWith')} ${esc(row.counterpart)}</small></span>
        ${incoming ? action('open-share','use','','',row.id) : ''}
        ${action('drop-share',incoming ? 'dismiss' : 'removeShare','','quiet',row.id)}
      </div>`).join('')}</div></section>`;
  }

  function page() {
    if (!session()) return heading('friends') + (cloud
      ? button('account',t('signIn'),'account','primary')
      : `<p class="empty">${t('cloudOff')}</p>`);
    if (profile === undefined) return heading('friends') + waiting();
    if (!profile) return heading('friends') + `<p class="empty">${t('profileNeeded')}</p>${action('profile','createProfile','plus','primary')}`;
    if (visited) return heading('profile', action('back','back','','quiet')) +
      identity(visited.person, otherAvatar) + `<section class="section profile-section"><h2>${t('hardware')}</h2>
        ${pcCards(visited.computers,false)}</section>`;
    const accepted = friends.filter(friend => friend.accepted);
    const incoming = friends.filter(friend => !friend.accepted && !friend.outgoing);
    const outgoing = friends.filter(friend => !friend.accepted && friend.outgoing);
    return heading('friends',action('refresh','refresh','','quiet')) + `
      <form class="section actions" data-social-form="friend">
        <input required name="handle" maxlength="25" placeholder="@${t('handle')}" aria-label="${t('handle')}">
        <button class="primary">${icon('plus',15)}${t('addFriend')}</button>
      </form>
      ${incoming.length ? `<section class="section"><h2>${t('requestIncoming')}</h2>${friendRows(incoming,'incoming')}</section>` : ''}
      <section class="section">${accepted.length ? friendRows(accepted,'accepted') : `<p class="empty">${t('noFriends')}</p>`}</section>
      ${shareRows(true)}${shareRows(false)}
      ${outgoing.length ? `<section class="section"><h2>${t('requestOutgoing')}</h2>${friendRows(outgoing,'outgoing')}</section>` : ''}`;
  }

  function showForm(id, title, body, submit, entity = '') {
    if (dialog.open) return;
    dialog.innerHTML = `<form data-social-form="${id}" data-id="${esc(entity)}"><h2>${t(title)}</h2>${body}
      <div class="actions">${action('cancel','cancel','','quiet')}<button class="primary">${t(submit)}</button></div></form>`;
    dialog.showModal();
  }

  function profileForm() {
    showForm('profile',profile ? 'editProfile' : 'createProfile',`<div class="field-grid">
      <label>${t('displayName')}<input name="display_name" required maxlength="48" value="${esc(profile?.display_name)}"></label>
      <label>${t('handle')}<input name="handle" required pattern="[A-Za-z0-9_]{3,24}" maxlength="24" autocomplete="off" value="${esc(profile?.handle)}"></label>
      <label class="wide">${t('bio')}<textarea name="bio" maxlength="160">${esc(profile?.bio)}</textarea></label>
      </div>`,'saveProfile');
  }

  function pcForm(id) {
    const pc = builds.find(item => item.id === id);
    const field = (name, label, size, extra = '') => `<label>${t(label)}
      <input name="${name}" maxlength="${size}" value="${esc(pc?.[name])}" ${extra}></label>`;
    showForm('pc',pc ? 'editPc' : 'addPc',`<div class="field-grid">
      ${field('name','pcName',48,'required')}
      <label>${t('audience')}<select name="audience">
        <option value="private">${t('pcPrivate')}</option><option value="friends" ${pc?.share_with_friends ? 'selected' : ''}>${t('pcFriends')}</option>
      </select></label>
      ${specs.map(name => field(name,name,120)).join('')}
      <div class="wide">${action('detect','detectPc','','quiet')}</div>
      </div>`,'savePc',pc?.id);
  }

  async function visit(user) {
    const owner = session()?.user.id;
    const request = ++generation;
    const [personData, computers] = await Promise.all([
      cloud.from('profiles').select().eq('id', user).maybeSingle(),
      cloud.from('pc_builds').select().eq('owner_id', user).order('name'),
    ]);
    const person = read(personData);
    if (!person) return notify('friendNotFound');
    const photo = await avatarOf(person);
    if (request !== generation || owner !== session()?.user.id) {
      clearAvatar(photo);
      return;
    }
    otherAvatar = clearAvatar(otherAvatar);
    otherAvatar = photo;
    visited = { person, computers:read(computers) };
    render();
  }

  function resetVisit() {
    visited = null;
    otherAvatar = clearAvatar(otherAvatar);
  }

  async function editPhoto(file) {
    const user = session()?.user.id;
    if (!profile || !user || avatarBusy) return;
    avatarBusy = true;
    render();
    try {
      if (file) {
        const blob = await createAvatar(file);
        if (session()?.user.id !== user) return;
        read(await cloud.storage.from(bucket).upload(avatarPath(user), blob, {
          contentType:'image/webp', cacheControl:'0', upsert:true,
        }));
      } else {
        read(await cloud.storage.from(bucket).remove([avatarPath(user)]));
      }
      if (session()?.user.id !== user) return;
      read(await cloud.from('profiles').update({ avatar_revision:file ? crypto.randomUUID() : null }).eq('id',user));
      notify('photoSaved');
      await refresh();
    } finally {
      avatarBusy = false;
      render();
    }
  }

  async function handleAction(name, control) {
    const user = session()?.user.id;
    const id = control.dataset.id;
    if (name === 'cancel') { dialog.close(); return; }
    if (!cloud || !user) return;
    if (name === 'refresh') return refresh();
    if (name === 'profile') return profileForm();
    if (name === 'pc') return pcForm(id);
    if (name === 'photo') { document.querySelector('#avatar-file')?.click(); return; }
    if (name === 'back') { resetVisit(); render(); return; }
    if (name === 'visit') return visit(id);
    if (name === 'detect') {
      const form = control.closest('form');
      control.disabled = true;
      try {
        const info = await invoke('read_pc_hardware');
        if (form.isConnected && dialog.open) {
          for (const field of specs) {
            if (info[field]) form.elements.namedItem(field).value = String(info[field]).trim().slice(0,120);
          }
        }
      } catch { notify('detectFailed'); }
      finally { control.disabled = false; }
      return;
    }
    if (name === 'remove-photo') {
      if (await confirm(t('removePhoto'),'')) await editPhoto(null);
      return;
    }
    if (name === 'delete-pc') {
      if (!await confirm(t('delete'),'')) return;
      read(await cloud.from('pc_builds').delete().eq('id',id));
    }
    if (name === 'accept') {
      if (!read(await cloud.rpc('nuse_accept_friend',{ request_id:id }))) return refresh();
    }
    if (name === 'drop') {
      const friend = friends.find(item => item.friendship_id === id);
      if (friend?.accepted && !await confirm(t('removeFriend'),'')) return;
      read(await cloud.from('friendships').delete().eq('id',id));
    }
    if (name === 'drop-share') {
      read(await cloud.from('friend_configuration_shares').delete().eq('id',id));
    }
    if (name === 'open-share') {
      const [row] = read(await cloud.rpc('nuse_open_friend_share',{ share_id:id }));
      if (!row) return notify('shareUnavailable');
      return loadSelection(row.selections);
    }
    if (name === 'send-config') {
      if (profile === undefined) await refresh();
      if (!profile) return notify('profileNeeded');
      const recipients = friends.filter(friend => friend.accepted);
      if (!recipients.length) return notify('noFriends');
      return showForm('send-config','sendConfig',`<label class="field-grid">${t('friends')}<select name="recipient" required>
        ${recipients.map(friend => `<option value="${esc(friend.profile_id)}">${esc(friend.display_name)} (@${esc(friend.handle)})</option>`).join('')}
        </select></label>`,'sendConfig',id);
    }
    await refresh();
  }

  async function submit(form) {
    const user = session()?.user.id;
    if (!cloud || !user) return;
    const id = form.dataset.id;
    const actionName = form.dataset.socialForm;
    const data = new FormData(form);
    const value = key => String(data.get(key) ?? '').trim();
    if (actionName === 'profile') {
      const handle = value('handle').toLowerCase();
      if (!/^[a-z0-9_]{3,24}$/.test(handle)) return notify('handleInvalid');
      const row = { handle, display_name:value('display_name'), bio:value('bio') };
      const creating = !profile;
      if (creating) read(await cloud.from('profiles').insert(row));
      else read(await cloud.from('profiles').update(row).eq('id',user));
      dialog.close();
      if (creating) goAccount();
      notify('profileSaved');
    }
    if (actionName === 'pc') {
      const row = { name:value('name'), share_with_friends:value('audience') === 'friends',
        ...Object.fromEntries(specs.map(field => [field,value(field)])) };
      if (id) read(await cloud.from('pc_builds').update(row).eq('id',id));
      else read(await cloud.from('pc_builds').insert(row));
      dialog.close();
      notify('pcSaved');
    }
    if (actionName === 'friend') {
      const handle = value('handle').replace(/^@/,'').toLowerCase();
      if (!/^[a-z0-9_]{3,24}$/.test(handle)) return notify('handleInvalid');
      read(await cloud.rpc('nuse_request_friend',{ friend_handle:handle }));
      form.reset();
      notify('requestSent');
    }
    if (actionName === 'send-config') {
      read(await cloud.rpc('nuse_share_with_friend',{ config_id:id, friend_id:value('recipient') }));
      dialog.close();
      notify('friendSent');
    }
    await refresh();
  }

  return { account, page, refresh, clear, resetVisit, handleAction, submit, editPhoto };
}
