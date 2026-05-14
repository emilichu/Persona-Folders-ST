import { eventSource, event_types, saveSettingsDebounced } from '../../../../script.js';
import { extension_settings } from '../../../extensions.js';
import { Popup, POPUP_TYPE, POPUP_RESULT } from '../../../popup.js';
import { t } from '../../../i18n.js';
import { uuidv4 } from '../../../utils.js';

const MODULE_NAME = 'personaFolders';
const UNCATEGORIZED_ID = '__uncategorized__';

const DEFAULT_SETTINGS = {
    folders: [],            // [{ id, name, collapsed }]
    assignments: {},        // { [avatarId]: folderId }
    uncategorizedCollapsed: false,
};

/** @returns {{folders: Array<{id:string,name:string,collapsed:boolean}>, assignments: Record<string,string>, uncategorizedCollapsed: boolean}} */
function settings() {
    return extension_settings[MODULE_NAME];
}

function ensureSettings() {
    extension_settings[MODULE_NAME] = extension_settings[MODULE_NAME] || structuredClone(DEFAULT_SETTINGS);
    const s = extension_settings[MODULE_NAME];
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
        if (s[key] === undefined) s[key] = structuredClone(DEFAULT_SETTINGS[key]);
    }
    // Normalize: drop assignments pointing to deleted folders
    const folderIds = new Set(s.folders.map(f => f.id));
    for (const [avatarId, folderId] of Object.entries(s.assignments)) {
        if (!folderIds.has(folderId)) delete s.assignments[avatarId];
    }
}

function save() {
    saveSettingsDebounced();
}

function findFolder(id) {
    return settings().folders.find(f => f.id === id);
}

function folderOfAvatar(avatarId) {
    const id = settings().assignments[avatarId];
    if (!id) return null;
    return findFolder(id) || null;
}

// -------- Grouping the persona list --------

let observer = null;
let reapplyPending = false;

/**
 * Reorder rendered .avatar-container nodes by folder and insert folder headers.
 * The observer is disconnected during our own DOM mutations to prevent re-entry.
 */
function applyGrouping() {
    const block = document.getElementById('user_avatar_block');
    if (!block) return;

    // Pause observer while we mutate the block ourselves
    if (observer) observer.disconnect();
    try {
        // Strip any leftover headers from a prior pass (ST re-render kept them around)
        block.querySelectorAll(':scope > .pf-folder-header').forEach(n => n.remove());

        const items = Array.from(block.querySelectorAll(':scope > .avatar-container'));
        if (items.length === 0) return;

        const s = settings();
        const folderOrder = s.folders.map(f => f.id);
        // Preserve incoming alphabetical order from ST within each folder bucket
        const buckets = new Map();
        folderOrder.forEach(id => buckets.set(id, []));
        buckets.set(UNCATEGORIZED_ID, []);

        for (const node of items) {
            const avatarId = node.getAttribute('data-avatar-id');
            ensureAssignButton(node, avatarId);
            const fid = s.assignments[avatarId];
            if (fid && buckets.has(fid)) {
                buckets.get(fid).push(node);
            } else {
                buckets.get(UNCATEGORIZED_ID).push(node);
            }
        }

        // Find a stable anchor (the "+" upload tile, if present) so we re-insert after it
        const uploadTile = block.querySelector(':scope > .avatar_upload');
        const fragment = document.createDocumentFragment();

        const renderBucket = (folderId) => {
            const nodes = buckets.get(folderId) || [];
            if (nodes.length === 0) return;
            const folder = folderId === UNCATEGORIZED_ID
                ? { id: UNCATEGORIZED_ID, name: t`Uncategorized`, collapsed: s.uncategorizedCollapsed }
                : findFolder(folderId);
            if (!folder) return;
            const header = buildFolderHeader(folder, nodes.length);
            fragment.appendChild(header);
            for (const node of nodes) {
                if (folder.collapsed) node.dataset.pfHidden = '1';
                else delete node.dataset.pfHidden;
                fragment.appendChild(node);
            }
        };

        for (const id of folderOrder) renderBucket(id);
        renderBucket(UNCATEGORIZED_ID); // always last

        // fragment.appendChild(node) above already moved each .avatar-container
        // out of the block into the fragment, so the block now holds only the
        // upload tile (if any). Re-insert the ordered fragment.
        if (uploadTile) {
            uploadTile.after(fragment);
        } else {
            block.appendChild(fragment);
        }
    } finally {
        if (observer) observer.observe(document.getElementById('user_avatar_block'), { childList: true });
    }
}

function buildFolderHeader(folder, count) {
    const el = document.createElement('div');
    el.className = 'pf-folder-header';
    if (folder.collapsed) el.classList.add('pf-collapsed');
    el.dataset.pfFolderId = folder.id;
    el.innerHTML = `
        <i class="pf-caret fa-solid fa-chevron-down"></i>
        <i class="fa-solid fa-folder"></i>
        <span class="pf-folder-name"></span>
        <span class="pf-folder-count"></span>
    `;
    el.querySelector('.pf-folder-name').textContent = folder.name;
    el.querySelector('.pf-folder-count').textContent = `(${count})`;
    el.addEventListener('click', () => toggleCollapse(folder.id));
    return el;
}

function toggleCollapse(folderId) {
    const s = settings();
    if (folderId === UNCATEGORIZED_ID) {
        s.uncategorizedCollapsed = !s.uncategorizedCollapsed;
    } else {
        const folder = findFolder(folderId);
        if (!folder) return;
        folder.collapsed = !folder.collapsed;
    }
    save();
    invalidateAndRegroup();
}

/** Trigger a fresh grouping pass. */
function invalidateAndRegroup() {
    applyGrouping();
}

// -------- Per-persona "assign to folder" button --------

function ensureAssignButton(avatarContainer, avatarId) {
    if (!avatarContainer || avatarContainer.querySelector(':scope .pf-assign-btn')) return;
    const states = avatarContainer.querySelector('.avatar_container_states');
    if (!states) return;
    const btn = document.createElement('div');
    btn.className = 'pf-assign-btn avatar_state has_hover_label menu_button menu_button_icon';
    btn.title = t`Assign to folder`;
    btn.innerHTML = `
        <i class="icon fa-solid fa-folder fa-fw"></i>
        <div class="label" data-i18n="Folder">${t`Folder`}</div>
    `;
    const folder = folderOfAvatar(avatarId);
    if (folder) {
        btn.classList.add('pf-assigned');
        btn.title = t`Folder` + ': ' + folder.name;
    }
    btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        openAssignPopup(avatarId);
    });
    states.appendChild(btn);
}

async function openAssignPopup(avatarId) {
    const s = settings();
    const current = s.assignments[avatarId] || UNCATEGORIZED_ID;
    const wrap = document.createElement('div');
    const title = document.createElement('h3');
    title.textContent = t`Assign to folder`;
    wrap.appendChild(title);
    const list = document.createElement('div');
    list.className = 'pf-pick-list';
    wrap.appendChild(list);

    const choices = [{ id: UNCATEGORIZED_ID, name: t`Uncategorized` }, ...s.folders.map(f => ({ id: f.id, name: f.name }))];
    let chosen = current;

    for (const c of choices) {
        const row = document.createElement('div');
        row.className = 'pf-pick-item';
        if (c.id === current) row.classList.add('pf-pick-selected');
        row.textContent = c.name;
        row.dataset.folderId = c.id;
        row.addEventListener('click', () => {
            list.querySelectorAll('.pf-pick-item').forEach(n => n.classList.remove('pf-pick-selected'));
            row.classList.add('pf-pick-selected');
            chosen = c.id;
        });
        list.appendChild(row);
    }

    const popup = new Popup(wrap, POPUP_TYPE.CONFIRM, '', { okButton: t`Assign`, cancelButton: t`Cancel` });
    const result = await popup.show();
    if (result !== POPUP_RESULT.AFFIRMATIVE) return;

    if (chosen === UNCATEGORIZED_ID) {
        delete s.assignments[avatarId];
    } else {
        s.assignments[avatarId] = chosen;
    }
    save();
    invalidateAndRegroup();
}

// -------- Settings drawer (folder CRUD + reorder) --------

function buildSettingsDrawer() {
    const html = `
        <div id="pf_settings_container" class="extension_container">
            <div class="inline-drawer">
                <div class="inline-drawer-toggle inline-drawer-header">
                    <b>${t`Persona Folders`}</b>
                    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
                </div>
                <div class="inline-drawer-content">
                    <small class="text_muted">${t`Group personas into named, collapsible folders. Use the folder button on each persona to assign it.`}</small>
                    <div id="pf_settings_list"></div>
                    <div id="pf_new_folder_row">
                        <input id="pf_new_folder_name" class="text_pole" type="text" placeholder="${t`New folder name`}">
                        <div id="pf_add_folder_btn" class="menu_button menu_button_icon" title="${t`Add folder`}">
                            <i class="fa-solid fa-plus"></i>
                            <span>${t`Add`}</span>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    `;
    const target = document.getElementById('extensions_settings');
    if (!target) return;
    target.insertAdjacentHTML('beforeend', html);

    document.getElementById('pf_add_folder_btn').addEventListener('click', addFolderFromInput);
    document.getElementById('pf_new_folder_name').addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') {
            ev.preventDefault();
            addFolderFromInput();
        }
    });
    renderSettingsList();
}

function addFolderFromInput() {
    const input = /** @type {HTMLInputElement} */(document.getElementById('pf_new_folder_name'));
    const name = (input.value || '').trim();
    if (!name) return;
    const s = settings();
    if (s.folders.some(f => f.name.toLowerCase() === name.toLowerCase())) {
        toastr.warning(t`A folder with that name already exists.`);
        return;
    }
    s.folders.push({ id: uuidv4(), name, collapsed: false });
    input.value = '';
    save();
    renderSettingsList();
    invalidateAndRegroup();
}

function renderSettingsList() {
    const list = document.getElementById('pf_settings_list');
    if (!list) return;
    list.innerHTML = '';
    const s = settings();
    if (s.folders.length === 0) {
        const empty = document.createElement('small');
        empty.className = 'text_muted';
        empty.textContent = t`No folders yet. Add one below.`;
        list.appendChild(empty);
        return;
    }
    s.folders.forEach((folder, index) => {
        const row = document.createElement('div');
        row.className = 'pf-folder-row';
        row.dataset.folderId = folder.id;

        const nameInput = document.createElement('input');
        nameInput.type = 'text';
        nameInput.className = 'text_pole pf-folder-name-input';
        nameInput.value = folder.name;
        nameInput.addEventListener('change', () => renameFolder(folder.id, nameInput.value));

        const buttons = document.createElement('div');
        buttons.className = 'pf-row-buttons';

        const upBtn = mkIconBtn('fa-arrow-up', t`Move up`, () => moveFolder(folder.id, -1));
        const downBtn = mkIconBtn('fa-arrow-down', t`Move down`, () => moveFolder(folder.id, +1));
        const delBtn = mkIconBtn('fa-trash', t`Delete folder`, () => deleteFolder(folder.id));
        if (index === 0) upBtn.classList.add('disabled');
        if (index === s.folders.length - 1) downBtn.classList.add('disabled');

        buttons.append(upBtn, downBtn, delBtn);
        row.append(nameInput, buttons);
        list.appendChild(row);
    });
}

function mkIconBtn(icon, title, onClick) {
    const btn = document.createElement('div');
    btn.className = 'menu_button menu_button_icon';
    btn.title = title;
    btn.innerHTML = `<i class="fa-solid ${icon}"></i>`;
    btn.addEventListener('click', onClick);
    return btn;
}

function renameFolder(folderId, newName) {
    newName = (newName || '').trim();
    const folder = findFolder(folderId);
    if (!folder) return;
    if (!newName) {
        toastr.warning(t`Folder name cannot be empty.`);
        renderSettingsList();
        return;
    }
    const s = settings();
    if (s.folders.some(f => f.id !== folderId && f.name.toLowerCase() === newName.toLowerCase())) {
        toastr.warning(t`A folder with that name already exists.`);
        renderSettingsList();
        return;
    }
    folder.name = newName;
    save();
    invalidateAndRegroup();
}

function moveFolder(folderId, delta) {
    const s = settings();
    const i = s.folders.findIndex(f => f.id === folderId);
    const j = i + delta;
    if (i < 0 || j < 0 || j >= s.folders.length) return;
    [s.folders[i], s.folders[j]] = [s.folders[j], s.folders[i]];
    save();
    renderSettingsList();
    invalidateAndRegroup();
}

async function deleteFolder(folderId) {
    const folder = findFolder(folderId);
    if (!folder) return;
    const popup = new Popup(t`Delete folder "${folder.name}"? Personas in it will move to Uncategorized.`, POPUP_TYPE.CONFIRM);
    const result = await popup.show();
    if (result !== POPUP_RESULT.AFFIRMATIVE) return;
    const s = settings();
    s.folders = s.folders.filter(f => f.id !== folderId);
    for (const [avatarId, fid] of Object.entries(s.assignments)) {
        if (fid === folderId) delete s.assignments[avatarId];
    }
    save();
    renderSettingsList();
    invalidateAndRegroup();
}

// -------- Lifecycle --------

function setupObserver() {
    const block = document.getElementById('user_avatar_block');
    if (!block) return;
    observer = new MutationObserver(() => {
        // The observer is disconnected during our own mutations, so any callback
        // here means ST changed the children (pagination / re-render). Coalesce.
        if (reapplyPending) return;
        reapplyPending = true;
        queueMicrotask(() => {
            reapplyPending = false;
            applyGrouping();
        });
    });
    observer.observe(block, { childList: true });
}

function onPersonaDeleted({ avatarId }) {
    const s = settings();
    if (s.assignments[avatarId]) {
        delete s.assignments[avatarId];
        save();
    }
}

export async function init() {
    ensureSettings();
    buildSettingsDrawer();
    setupObserver();
    // Initial pass (in case the list rendered before our observer hooked up)
    applyGrouping();

    eventSource.on(event_types.PERSONA_DELETED, onPersonaDeleted);
    // Persona create/update/rename don't change folder assignment but may re-render rows
    const rerender = () => invalidateAndRegroup();
    eventSource.on(event_types.PERSONA_CREATED, rerender);
    eventSource.on(event_types.PERSONA_UPDATED, rerender);
    eventSource.on(event_types.PERSONA_RENAMED, rerender);
}
