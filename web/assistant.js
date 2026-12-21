import { icon } from './icons.js';
import { getHistory, putHistory, pushHistory, pullThreads, pullMessages, mergeMessages } from './assistant-history.js';
import { fileLimit, fileTypes, readAssistantFile } from './assistant-files.js';

const providers = {
  openai:{ name:'OpenAI', models:['gpt-6.3-astra','gpt-6.2-sol','gpt-5.6-luna'] },
  deepseek:{ name:'DeepSeek', models:['deepseek-flash','deepseek-v4-pro'] },
  gemini:{ name:'Gemini', models:['gemini-4-neon','gemini-4-carbon','gemini-helium'] },
  ollama:{ name:'Ollama', models:['qwen3:8b','gemma3:4b','llama3.2'] },
  openrouter:{ name:'OpenRouter', models:['openrouter/auto','~openai/gpt-sol-latest'] },
};

const pages = {
  view_apps:'apps', view_tweaks:'tweaks', view_features:'features', view_store:'appx',
  view_tools:'tools', repair_tools:'tools', view_configs:'configs', view_friends:'friends', view_account:'account', view_settings:'settings',
};
const actions = {
  startup:['aiStartup'], storage:['aiStorage'], task_manager:['aiTaskManager'],
  disk_cleanup:['aiCleanup','aiCleanupDetail'], restore_point:['aiRestore','aiRestoreDetail'],
  flush_dns:['aiDns','aiDnsDetail'], windows_update:['aiWindowsUpdate'], power:['aiPower'],
  repair_tools:['aiRepair'], upgrade_apps:['aiUpgrade','aiUpgradeDetail'], prepare_apps:['aiPrepare','aiPrepareDetail'],
};

function preferences() {
  try { return JSON.parse(localStorage.getItem('nuse.ai.providers') ?? '{}') ?? {}; }
  catch { return {}; }
}

const recent = (a,b) => new Date(b.updatedAt) - new Date(a.updatedAt);
const modelId = value => typeof value === 'string' && /^[a-zA-Z0-9_.:/~@+-]{1,180}$/.test(value);

export function createAssistant({ invoke, cloud, getSession, pt, desktop, t, esc, button, heading, notify, confirm, navigate, loadSelection, catalog, render }) {
  const stored = preferences();
  let provider = Object.hasOwn(providers,stored.provider) ? stored.provider : 'openai';
  const models = Object.fromEntries(Object.keys(providers).map(id =>
    [id, modelId(stored.models?.[id]) ? stored.models[id] : providers[id].models[0]]));
  const discovered = Object.create(null);
  const keyStatus = Object.create(null);
  let profileScope = '';
  let history = { threads:[], deleted:[] };
  let selected = null;
  let historyLoaded = false;
  let syncing = false;
  let syncError = false;
  let busy = '';
  let draft = '';
  let attachments = [];
  let readingFiles = false;
  let retry = null;
  let actionBusy = false;
  const replies = new Map();
  const sentFiles = new Map();
  const threadById = id => history.threads.find(thread => thread.id === id);
  const account = () => getSession()?.user.id;
  const scope = () => account() ?? 'local';
  const syncKey = () => `nuse.ai.sync.${account()}`;
  const syncEnabled = () => Boolean(cloud && account() && localStorage.getItem(syncKey()) === 'yes');
  const current = (id, data) => id === scope() && data === history;
  const act = (name, label, glyph = '', classes = '', attrs = '') =>
    button(`ai-${name}`,t(label),glyph,classes,attrs);
  const brand = id => `<img class="provider-logo provider-${id}" src="/providers/${id}.svg" alt="" width="18" height="18">`;
  const error = value => notify(typeof value === 'string' ? value : value?.message ?? 'aiProviderFailure');

  async function persist(id = profileScope, data = history) {
    try { await putHistory(id,data); }
    catch { notify('aiStorageFailed'); }
  }

  async function sync(pull = false) {
    if (!syncEnabled() || !historyLoaded || syncing) return;
    const id = profileScope;
    const data = history;
    syncing = true;
    try {
      await pushHistory(cloud,data,() => current(id,data));
      if (pull && current(id,data)) {
        const threads = await pullThreads(cloud);
        if (!current(id,data)) return;
        const remoteIds = new Set(threads.map(row => row.id));
        for (const row of threads) {
          const existing = threadById(row.id);
          if (existing) {
            if (new Date(row.updated_at) > new Date(existing.updatedAt)) {
              existing.updatedAt = row.updated_at;
              existing.title = row.title;
            }
          } else if (!data.deleted.includes(row.id)) {
            data.threads.push({ id:row.id, title:row.title, updatedAt:row.updated_at, messages:[] });
          }
        }
        // A short complete remote list makes deletions on another PC observable.
        if (threads.length < 150) {
          data.threads = data.threads.filter(thread => remoteIds.has(thread.id) ||
            thread.messages.some(message => !message.synced));
          if (selected && !threadById(selected)) selected = null;
        }
      }
      if (current(id,data)) syncError = false;
    } catch {
      if (current(id,data)) { syncError = true; notify('aiSyncFailed'); }
    } finally {
      if (current(id,data)) { syncing = false; await persist(id,data); }
    }
  }

  async function loadScope() {
    const id = scope();
    if (profileScope === id && historyLoaded) return;
    profileScope = id;
    selected = null;
    draft = '';
    attachments = [];
    readingFiles = false;
    retry = null;
    busy = '';
    actionBusy = false;
    historyLoaded = false;
    syncError = false;
    syncing = false;
    replies.clear();
    sentFiles.clear();
    history = { threads:[], deleted:[] };
    let cached;
    try { cached = await getHistory(id); }
    catch { notify('aiStorageFailed'); }
    if (scope() !== id || profileScope !== id) return;
    if (cached) history = cached;
    historyLoaded = true;
    selected = history.threads.slice().sort(recent)[0]?.id ?? null;
    render();
  }

  async function openThread(id) {
    selected = id;
    draft = '';
    attachments = [];
    retry = null;
    render();
    const thread = threadById(id);
    const data = history;
    const owner = profileScope;
    if (!thread || !syncEnabled()) return;
    try {
      const messages = await pullMessages(cloud,id);
      if (!current(owner,data) || !threadById(id)) return;
      thread.messages = mergeMessages(thread.messages,messages);
      await persist(owner,data);
      if (selected === id) render();
    } catch {
      if (current(owner,data)) { syncError = true; render(); }
    }
  }

  async function enter() {
    await loadScope();
    if (syncEnabled() && !busy) {
      await sync(true);
      const id = selected ?? history.threads.slice().sort(recent)[0]?.id;
      if (id) await openThread(id);
    }
    render();
  }

  async function settingsEnter() {
    if (!desktop) return;
    const id = provider;
    try {
      keyStatus[id] = await invoke('assistant_key_status',{ provider:id });
    } catch (err) { error(err); }
    if (provider === id && !document.querySelector('#ai-provider-settings')?.matches(':focus-within')) render();
  }

  function settings() {
    const names = [...new Set([...providers[provider].models,...(discovered[provider] ?? [])])];
    const cards = Object.entries(providers).map(([id,item]) => `<button type="button" data-action="ai-provider"
      data-id="${id}" class="provider-button" aria-pressed="${provider === id}">${brand(id)}${item.name}</button>`).join('');
    return `<section class="section ai-options" id="ai-provider-settings">
      <h2>${t('aiSettings')}</h2><div class="provider-grid" role="group" aria-label="${t('aiProvider')}">${cards}</div>
      <form class="field-grid" id="ai-settings-form" data-ai-form="settings" autocomplete="off">
        ${provider === 'ollama' ? `<p class="caption wide">${t('aiLocal')}</p>` : `
          <label class="wide">${t('aiKey')}<input name="key" type="password" maxlength="2048"
            autocomplete="off" placeholder="${t(keyStatus[provider] ? 'aiKeyStored' : 'aiNoKey')}"></label>`}
        <label class="wide">${t('aiCustomModel')}<input name="model" required list="ai-models"
          maxlength="180" spellcheck="false" autocomplete="off" value="${esc(models[provider])}">
          <datalist id="ai-models">${names.map(name => `<option value="${esc(name)}"></option>`).join('')}</datalist></label>
        <div class="actions wide"><button class="primary">${t('aiSave')}</button>
          ${act('models','aiModels')}${keyStatus[provider] && provider !== 'ollama' ? act('remove-key','aiRemoveKey','','quiet') : ''}</div>
      </form>
      <div class="row"><span class="item-text">${t('aiSync')}</span>
        ${account() ? `<input class="switch" type="checkbox" role="switch" data-ai-sync aria-label="${t('aiSync')}"
          ${syncEnabled() ? 'checked' : ''}>` : `<small>${t('aiCloudNote')}</small>`}</div>
    </section>`;
  }

  function proposals(message) {
    const offered = replies.get(message.id) ?? [];
    return offered.filter(row => actions[row.id] || pages[row.id]).map((row,index) => {
      if (row.status) return `<p class="caption">${t(row.status)}</p>`;
      const title = t(actions[row.id]?.[0] ?? pages[row.id]);
      return `<div class="ai-proposal"><div class="item-text"><strong>${esc(title)}</strong>
        ${row.reason ? `<p>${esc(row.reason)}</p>` : ''}</div><div class="actions">
        ${act('approve','aiApprove','check','',`data-message="${message.id}" data-index="${index}" ${busy || actionBusy ? 'disabled' : ''}`)}
        ${act('dismiss','aiDismiss','','quiet',`data-message="${message.id}" data-index="${index}"`)}
        </div></div>`;
    }).join('');
  }

  function page() {
    const thread = threadById(selected);
    const list = history.threads.slice().sort(recent).map(item =>
      `<div class="ai-thread" ${item.id === selected ? 'data-current' : ''}>
        <button class="ai-thread-open" type="button" data-action="ai-thread" data-id="${item.id}" ${item.id === selected ? 'aria-current="page"' : ''}>
          ${icon('assistant',15)}<span>${esc(item.title)}</span></button>
        <button class="ai-thread-delete" type="button" data-action="ai-delete" data-id="${item.id}"
          aria-label="${t('aiDelete')}: ${esc(item.title)}" title="${t('aiDelete')}" ${busy || actionBusy ? 'disabled' : ''}>${icon('trash',15)}</button>
      </div>`).join('');
    return `<div class="ai-page">${heading('assistant', `<div class="actions">${act('settings','aiSettings','settings','quiet')}</div>`)}
      <div class="ai-layout"><aside class="ai-list" aria-label="${t('aiThreads')}">
        <div class="ai-list-head">${act('new','aiNew','plus','primary',busy ? 'disabled' : '')}</div>
        <nav class="ai-threads">${list}</nav>
        ${syncError ? `<div class="ai-sync-caption">${act('sync','aiRetry','','quiet')}</div>` : ''}
      </aside><section class="ai-panel" aria-label="${t('assistant')}">
        <div class="ai-model-line">${brand(provider)}<span>${providers[provider].name}</span><small>${esc(models[provider])}</small></div>
        <div id="ai-transcript" class="ai-transcript" aria-live="polite">
          ${thread?.messages.length ? thread.messages.map(message => `<article class="ai-message is-${message.role}">
            <p>${esc(message.content)}</p>${message.role === 'assistant' ? proposals(message) : ''}</article>`).join('')
            : `<div class="ai-empty"><div class="ai-mascot" data-ai-mascot aria-hidden="true">
              <svg class="mascot-fallback" viewBox="0 0 140 140"><path fill="#f4f4f4"
                d="M15 79C15 47 33 25 70 25s55 22 55 54c0 25-24 34-55 34S15 104 15 79Z"/>
                <path fill="none" stroke="#111" stroke-width="6" d="M64 70c4-5 8-5 12 0m-57 0 7 1m88 0 7-1"/>
                <rect x="26" y="58" width="38" height="29" rx="10" fill="none" stroke="#111" stroke-width="6"/>
                <rect x="76" y="58" width="38" height="29" rx="10" fill="none" stroke="#111" stroke-width="6"/>
                <circle cx="45" cy="72" r="4" fill="#111"/><circle cx="95" cy="72" r="4" fill="#111"/>
              </svg></div><h2>${t('aiEmpty')}</h2></div>`}
          ${busy ? `<p class="caption" role="status">${t(busy)}</p>` : ''}
          ${retry && !busy ? act('retry','aiRetryReply','','quiet') : ''}
        </div>
        <form class="ai-compose" data-ai-form="message">
          <input id="ai-attachment-input" type="file" multiple accept="${fileTypes}" hidden>
          ${attachments.length ? `<div class="ai-attachments">${attachments.map((file,index) =>
            `<span class="ai-attachment">${icon('clip',14)}<span>${esc(file.name)}</span>
              <button type="button" data-action="ai-remove-file" data-id="${index}" title="${t('aiRemoveFile')}"
                aria-label="${t('aiRemoveFile')}: ${esc(file.name)}">${icon('close',13)}</button></span>`).join('')}</div>` : ''}
          <label class="ai-input"><textarea name="prompt" aria-label="${t('aiPrompt')}" placeholder="${t('aiPrompt')}"
            maxlength="12000" rows="2" ${!historyLoaded ? 'disabled' : ''}>${esc(draft)}</textarea></label>
          <div class="ai-compose-actions"><div class="actions">
            ${act('attach','aiAttach','clip','quiet',busy || readingFiles || attachments.length >= fileLimit ? 'disabled' : '')}
            ${act('analyze','aiAnalyze','tweaks','quiet',busy || actionBusy || readingFiles ? 'disabled' : '')}</div>
            <button class="primary" ${busy || readingFiles || actionBusy || !historyLoaded ? 'disabled' : ''}>${icon('arrow',15)}${t('aiSend')}</button></div>
        </form>
      </section></div></div>`;
  }

  function scrollToEnd() {
    const transcript = document.querySelector('#ai-transcript');
    if (transcript) transcript.scrollTop = transcript.scrollHeight;
  }

  const message = (role, content) => ({
    id:crypto.randomUUID(), role, content, createdAt:new Date().toISOString(), synced:false,
  });

  async function answer(thread, diagnostics = null) {
    const owner = profileScope;
    const data = history;
    const model = models[provider];
    const selectedProvider = provider;
    const recentMessages = thread.messages.filter(row => row.role !== 'note').slice(-24);
    let remaining = 40_000;
    const context = [];
    let remainingFiles = fileLimit;
    for (const { id, role, content } of recentMessages.reverse()) {
      if (content.length > remaining && context.length) break;
      const files = (sentFiles.get(id) ?? []).slice(0,remainingFiles);
      remainingFiles -= files.length;
      context.unshift({ role, content, files });
      remaining -= content.length;
    }
    busy = 'aiThinking';
    retry = null;
    render();
    scrollToEnd();
    try {
      const result = await invoke('assistant_chat',{
        provider:selectedProvider,model,history:context,pt:pt(),diagnostics,
      });
      if (!current(owner,data)) return;
      const reply = message('assistant',result.message);
      thread.messages.push(reply);
      thread.updatedAt = reply.createdAt;
      replies.set(reply.id,result.actions);
      await persist(owner,data);
      await sync();
    } catch (err) {
      if (current(owner,data)) { error(err); retry = { id:thread.id, diagnostics }; }
    } finally {
      if (current(owner,data)) { busy = ''; render(); scrollToEnd(); }
    }
  }

  async function send(text, diagnostics = null) {
    if (busy || readingFiles || actionBusy || !historyLoaded) return;
    if (!desktop) return notify('nativeOnly');
    const owner = profileScope;
    const data = history;
    const selectedProvider = provider;
    const existingThread = selected;
    if (!modelId(models[provider])) return notify('aiInvalidModel');
    const files = diagnostics ? [] : attachments.slice();
    const clean = text.trim() || (files.length ? t('aiAttachmentQuestion') : '');
    if (!clean) return;
    if (selectedProvider !== 'ollama' && !await invoke('assistant_key_status',{ provider:selectedProvider })) {
      return notify('aiMissingKey');
    }
    if (busy || actionBusy || readingFiles || !current(owner,data) ||
        selectedProvider !== provider || selected !== existingThread) return;
    retry = null;
    const note = files.length ? `\n\n${t('aiAttachedFiles')}: ${files.map(file => file.name).join(', ')}` : '';
    const entry = message('user',[...clean].slice(0,12000-[...note].length).join('') + note);
    if (files.length) {
      sentFiles.set(entry.id,files);
      while (sentFiles.size > 4) sentFiles.delete(sentFiles.keys().next().value);
    }
    let thread = threadById(selected);
    if (!thread) {
      thread = { id:crypto.randomUUID(), title:[...clean.replace(/\s+/g,' ')].slice(0,80).join(''),
        updatedAt:entry.createdAt, messages:[] };
      history.threads.unshift(thread);
      selected = thread.id;
    }
    thread.messages.push(entry);
    thread.updatedAt = entry.createdAt;
    draft = '';
    if (!diagnostics) attachments = [];
    busy = 'aiThinking';
    await persist(owner,data);
    if (!current(owner,data)) return;
    await answer(thread,diagnostics);
    if (current(owner,data) && retry) await sync();
  }

  async function addFiles(files) {
    if (busy || readingFiles || !historyLoaded) return;
    const owner = profileScope;
    const data = history;
    const room = fileLimit - attachments.length;
    if (files.length > room) notify('aiFileLimit');
    readingFiles = true;
    render();
    try {
      for (const input of files.slice(0,room)) {
        try {
          const file = await readAssistantFile(input);
          if (!current(owner,data)) return;
          attachments.push(file);
        } catch (err) {
          const key = err?.message;
          if (current(owner,data)) notify(['aiFileSize','aiFileType'].includes(key) ? key : 'aiFileType');
        }
      }
    } finally {
      if (current(owner,data)) { readingFiles = false; render(); }
    }
  }

  async function analyze() {
    if (!desktop) return notify('nativeOnly');
    if (busy || readingFiles) return;
    if (provider !== 'ollama' && !await invoke('assistant_key_status',{ provider })) return notify('aiMissingKey');
    busy = 'aiAnalyzing';
    render();
    const owner = profileScope;
    const data = history;
    try {
      const snapshot = await invoke('assistant_snapshot');
      if (!current(owner,data)) return;
      const drive = snapshot.disks.find(row => row.drive === snapshot.system_drive);
      const facts = [
        `${t('aiCpu')} · ${snapshot.cpu_percent}%`,
        `${t('aiRam')} · ${snapshot.memory_used_percent}% / ${snapshot.memory_total_gib} GiB`,
        ...(snapshot.disk_active_percent == null ? [] : [`${t('aiDisk')} · ${snapshot.disk_active_percent}%`]),
        ...(drive ? [`${t('aiFree')} · ${drive.free_gib} GiB / ${drive.capacity_gib} GiB`] : []),
        `${t('aiStartupCount')} · ${snapshot.startup_entries}`,
        ...snapshot.top_processes.slice(0,4).map(row => `${row.name} · ${row.memory_mib} MiB`),
      ];
      if (await confirm(t('aiSendSnapshot'),t(provider === 'ollama' ? 'aiSnapshotLocal' : 'aiSnapshotRemote'),facts) &&
          current(owner,data)) {
        busy = '';
        await send(t('aiAnalysisQuestion'),snapshot);
      }
    } finally {
      if (current(owner,data)) { busy = ''; render(); scrollToEnd(); }
    }
  }

  async function approve(control, dismiss) {
    if (actionBusy || busy) return;
    const thread = threadById(selected);
    const msg = thread?.messages.find(row => row.id === control.dataset.message);
    const proposal = msg && replies.get(msg.id)?.[Number(control.dataset.index)];
    if (!proposal || proposal.status) return;
    if (dismiss) {
      proposal.status = 'aiDeclined';
      render();
      return;
    }
    if (pages[proposal.id]) {
      proposal.status = 'aiApplied';
      navigate(pages[proposal.id]);
      return;
    }
    const [title, description] = actions[proposal.id] ?? [];
    if (!title) return;
    const normalize = value => value.trim().toLocaleLowerCase();
    const inputs = Array.isArray(proposal.items) ? proposal.items : [];
    const apps = proposal.id === 'prepare_apps' ? [...new Set(inputs.map(name =>
      catalog.items.find(row => row.section === 'apps' &&
        [row.id,row.title,row.winget ?? ''].some(value => normalize(value) === normalize(name)))
    ).filter(Boolean))] : [];
    if (proposal.id === 'prepare_apps' && !apps.length) return notify('selection');
    if (!await confirm(t(title),description ? t(description) : '',apps.map(item => item.title))) return;
    actionBusy = true;
    const owner = profileScope;
    const data = history;
    try {
      if (proposal.id === 'prepare_apps') loadSelection(apps.map(item => item.id));
      else await invoke('assistant_run_action',{ id:proposal.id });
      if (!current(owner,data)) return;
      proposal.status = 'aiApplied';
      const noted = message('note',`${t('aiApplied')} · ${t(title)}`);
      thread.messages.push(noted);
      thread.updatedAt = noted.createdAt;
      await persist(owner,data);
      await sync();
      notify('aiApplied');
    } catch (err) { error(err); }
    finally { if (current(owner,data)) { actionBusy = false; render(); } }
  }

  function savePreferences() {
    localStorage.setItem('nuse.ai.providers',JSON.stringify({ provider, models }));
  }
  async function saveSettings(form, notifySuccess = true) {
    const id = provider;
    const data = new FormData(form);
    const model = String(data.get('model') ?? '').trim();
    const key = String(data.get('key') ?? '').trim();
    if (!modelId(model)) throw new Error('aiInvalidModel');
    if (key && id !== 'ollama') {
      await invoke('assistant_store_key',{ provider:id,key });
      keyStatus[id] = true;
      form.elements.namedItem('key').value = '';
    }
    models[id] = model;
    savePreferences();
    if (notifySuccess) notify('aiSaved');
  }

  async function action(name, control) {
    if (name === 'settings') {
      navigate('settings');
      document.querySelector('#ai-provider-settings')?.scrollIntoView({ block:'start' });
      return;
    }
    if (name === 'provider') {
      provider = control.dataset.id;
      savePreferences();
      render();
      return settingsEnter();
    }
    if (name === 'new' && !readingFiles) { selected = null; draft = ''; attachments = []; retry = null; render(); return; }
    if (name === 'thread' && !busy && !readingFiles) return openThread(control.dataset.id);
    if (name === 'attach') return document.querySelector('#ai-attachment-input')?.click();
    if (name === 'remove-file') {
      attachments.splice(Number(control.dataset.id),1);
      render();
      return;
    }
    if (name === 'analyze') return analyze();
    if (name === 'retry' && retry && !busy) {
      const thread = threadById(retry.id);
      if (thread) return answer(thread,retry.diagnostics);
    }
    if (name === 'approve' || name === 'dismiss') return approve(control,name === 'dismiss');
    if (name === 'delete' && !busy && !readingFiles && !actionBusy) {
      const id = control.dataset.id;
      if (!threadById(id)) return;
      if (!await confirm(t('aiDelete'),'')) return;
      const thread = threadById(id);
      for (const entry of thread?.messages ?? []) {
        replies.delete(entry.id);
        sentFiles.delete(entry.id);
      }
      history.threads = history.threads.filter(item => item.id !== id);
      if (account()) history.deleted.push(id);
      if (selected === id) {
        selected = history.threads.slice().sort(recent)[0]?.id ?? null;
        retry = null;
        draft = '';
        attachments = [];
      }
      await persist();
      await sync();
      notify('aiDeleted');
      render();
    }
    if (name === 'sync') { await sync(true); render(); }
    if (name === 'models') {
      const id = provider;
      await saveSettings(document.querySelector('#ai-settings-form'),false);
      discovered[id] = await invoke('assistant_models',{ provider:id });
      notify(discovered[id].length ? 'aiModelsReady' : 'aiNoModels');
      render();
      document.querySelector('#ai-settings-form input[name="model"]')?.focus();
    }
    if (name === 'remove-key') {
      const id = provider;
      if (!await confirm(t('aiRemoveKey'),'')) return;
      await invoke('assistant_remove_key',{ provider:id });
      keyStatus[id] = false;
      render();
    }
  }

  async function toggleSync(enabled) {
    if (!account()) return;
    if (enabled && !await confirm(t('aiSync'),t('aiSyncConsent'))) { render(); return; }
    localStorage.setItem(syncKey(),enabled ? 'yes' : 'no');
    if (enabled) { await loadScope(); await sync(true); }
    render();
  }

  async function submit(form) {
    if (form.dataset.aiForm === 'message') return send(String(new FormData(form).get('prompt') ?? ''));
    if (!desktop) return notify('nativeOnly');
    await saveSettings(form);
    render();
  }

  return { page, settings, settingsEnter, enter, loadScope, action, submit, toggleSync, addFiles,
    setDraft: value => { draft = value; } };
}
