'use strict';
// Map editor front end. The .conf text is the model: it is split into blocks (the global
// part, then one per NODE/LINK), only the lines a field owns are rewritten, and everything
// else is kept as typed. The server draws the picture and reports where things landed.
(() => {
const $ = id => document.getElementById(id);
const base = document.body.dataset.baseUrl;

function h(tag, attrs = {}, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    el.append(...kids.filter(k => k !== null && k !== undefined && k !== false));
    return el;
}
function svgEl(tag, attrs) {
    const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    return el;
}
function button(label, onClick, cls) {
    const b = h('button', {type: 'button'}, label);
    if (cls) b.className = cls;
    b.addEventListener('click', onClick);
    return b;
}

async function api(name, params = {}, body) {
    const res = await fetch('mapeditor.php?' + new URLSearchParams({api: name, ...params}), body === undefined ? {} : {
        method: 'POST',
        headers: {'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest'},
        body: JSON.stringify(body),
    });
    if (res.redirected) throw new Error('Your LibreNMS session has ended. Log in again in another tab, then retry.');
    let data;
    try { data = await res.json(); } catch { data = {error: 'The server sent an unreadable reply (' + res.status + ').'}; }
    if (!res.ok || data.error) throw new Error(data.error || 'Request failed (' + res.status + ').');
    return data;
}

// ---- config text model -------------------------------------------------------------

function parse(text) {
    const blocks = [{type: 'MAP', name: '', lines: []}];
    for (const line of text.replace(/\r/g, '').split('\n')) {
        const m = /^\s*(NODE|LINK)\s+(\S+)\s*$/i.exec(line);
        if (m) blocks.push({type: m[1].toUpperCase(), name: m[2], lines: [line]});
        else blocks[blocks.length - 1].lines.push(line);
    }
    return blocks;
}
const serialize = bs => bs.flatMap(b => b.lines).join('\n');
const keyRx = key => new RegExp('^\\s*' + key + '(?:\\s+(.*))?$', 'i');
const isDirective = line => /^\s*[^#\s]/.test(line);

function getAll(b, key) {
    const rx = keyRx(key);
    return b.lines.slice(b.type === 'MAP' ? 0 : 1).map(l => rx.exec(l)).filter(Boolean).map(m => (m[1] || '').trim());
}
const get = (b, key) => getAll(b, key)[0] || '';

// replaces every line for key with one line per value (none removes the directive)
function setAll(b, key, values) {
    const rx = keyRx(key), first = b.type === 'MAP' ? 0 : 1;
    let at = -1;
    b.lines = b.lines.filter((l, i) => {
        if (i < first || !rx.test(l)) return true;
        if (at < 0) at = i;
        return false;
    });
    if (at < 0) {
        at = b.lines.length;
        while (at > first && !isDirective(b.lines[at - 1])) at--; // stay above trailing blanks and comments
    }
    b.lines.splice(at, 0, ...values.map(v => (b.type === 'MAP' ? '' : '\t') + key + ' ' + v));
}
const set = (b, key, value) => setAll(b, key, value === '' ? [] : [value]);

const vias = b => getAll(b, 'VIA').map(v => v.split(/\s+/).map(Number)).filter(v => v.length === 2 && v.every(Number.isFinite));
const ends = b => get(b, 'NODES').split(/\s+/).filter(Boolean); // each may carry an offset, "name:N"
const endName = token => token.split(':')[0];

// ---- state ---------------------------------------------------------------------------

let blocks = parse(''), mapName = '', savedText = '', lastText = '';
let undoStack = [], redoStack = [];
let sel = null;               // {type, name}
let tool = 'select';          // select | node | link | via
let linkFrom = null, drag = null, renderSeq = 0, images = [];
const emptyView = () => ({width: 0, height: 0, nodes: [], links: [], extras: []});
let view = emptyView();

const mapBlock = () => blocks[0];
const find = (type, name) => blocks.find(b => b.type === type && b.name === name);
const real = type => blocks.filter(b => b.type === type && b.name !== 'DEFAULT');
const selBlock = () => sel && find(sel.type, sel.name);
const isSel = (type, name) => !!sel && sel.type === type && sel.name === name;

function setStatus(text, isError) {
    $('status').textContent = text;
    $('status').classList.toggle('error', !!isError);
}

function uniqueName(type, wanted) {
    let name = wanted;
    for (let i = 2; find(type, name); i++) name = wanted + '-' + i;
    return name;
}

// call after changing blocks: records an undo step, redraws
function commit(rebuild = true) {
    const text = serialize(blocks);
    if (text === lastText) return;
    undoStack.push(lastText);
    redoStack = [];
    lastText = text;
    changed(rebuild);
}

function changed(rebuild) {
    if (sel && !selBlock()) sel = null;
    $('save').disabled = !mapName || lastText === savedText;
    $('undo').disabled = !undoStack.length;
    $('redo').disabled = !redoStack.length;
    if (document.activeElement !== $('rawmap')) $('rawmap').value = lastText;
    const raw = $('rawblock'), b = selBlock();
    if (rebuild) buildPanel();
    else if (raw && b && document.activeElement !== raw) raw.value = b.lines.join('\n');
    render();
}

function step(from, to) {
    if (!from.length) return;
    to.push(lastText);
    lastText = from.pop();
    blocks = parse(lastText);
    changed(true);
}

function select(next) {
    sel = next;
    buildPanel();
    drawOverlay();
}

function setTool(next) {
    tool = next;
    linkFrom = null;
    for (const t of ['select', 'node', 'link']) $('tool-' + t).setAttribute('aria-pressed', String(t === tool));
    $('overlay').dataset.tool = tool;
    setStatus({node: 'Click the map to place the node.', link: 'Click the first node of the link.', via: 'Click the map where the link should bend.',
        legend: 'Click the map where the legend should go.', timestamp: 'Click the map where the timestamp should go.'}[tool] || '');
}

// ---- drawing -------------------------------------------------------------------------

let renderTimer;
function render() {
    clearTimeout(renderTimer);
    renderTimer = setTimeout(async () => {
        const seq = ++renderSeq;
        if (!mapName) return drawOverlay();
        try {
            const r = await api('render', {}, {config: lastText});
            if (seq !== renderSeq) return; // a newer edit is already being drawn
            view = r;
            $('image').src = 'data:image/png;base64,' + r.png;
            if ($('status').classList.contains('error')) setStatus('');
        } catch (e) {
            if (seq === renderSeq) setStatus(e.message, true);
        }
        drawOverlay();
    }, 120);
}

function drawOverlay() {
    const svg = $('overlay');
    svg.replaceChildren();
    svg.setAttribute('width', view.width);
    svg.setAttribute('height', view.height);
    for (const l of view.links) {
        const p = svgEl('polygon', {points: l.points.map(pt => pt.join(',')).join(' '), class: 'link' + (isSel('LINK', l.name) ? ' sel' : '')});
        p.dataset.type = 'LINK';
        p.dataset.name = l.name;
        p.append(svgEl('title', {}));
        p.firstChild.textContent = 'Link ' + l.name;
        svg.append(p);
    }
    for (const n of view.nodes) {
        const g = svgEl('g', {class: 'node' + (isSel('NODE', n.name) ? ' sel' : '') + (linkFrom === n.name ? ' from' : '')});
        g.dataset.type = 'NODE';
        g.dataset.name = n.name;
        const boxes = n.boxes.length ? n.boxes : [[n.x - 8, n.y - 8, n.x + 8, n.y + 8]];
        for (const [x1, y1, x2, y2] of boxes) {
            g.append(svgEl('rect', {x: Math.min(x1, x2) - 2, y: Math.min(y1, y2) - 2, width: Math.abs(x2 - x1) + 4, height: Math.abs(y2 - y1) + 4}));
        }
        g.append(svgEl('title', {}));
        g.lastChild.textContent = 'Node ' + n.name;
        svg.append(g);
    }
    view.extras.forEach((x, i) => {
        const [x1, y1, x2, y2] = x.box;
        const r = svgEl('rect', {x: Math.min(x1, x2), y: Math.min(y1, y2), width: Math.abs(x2 - x1), height: Math.abs(y2 - y1), class: 'extra'});
        r.dataset.extra = i;
        r.append(svgEl('title', {}));
        r.firstChild.textContent = x.kind === 'legend' ? 'Legend (drag to move)' : 'Timestamp (drag to move)';
        svg.append(r);
    });
    const b = selBlock();
    if (b && b.type === 'LINK') {
        vias(b).forEach(([x, y], i) => {
            const c = svgEl('circle', {cx: x, cy: y, r: 6, class: 'via'});
            c.dataset.via = i;
            svg.append(c);
        });
    }
}

// ---- edits ---------------------------------------------------------------------------

function addNode(x, y) {
    const name = uniqueName('NODE', 'node' + (real('NODE').length + 1));
    const block = {type: 'NODE', name, lines: ['NODE ' + name, '\tLABEL ' + name, '\tPOSITION ' + x + ' ' + y, '']};
    const lastNode = blocks.findLastIndex(b => b.type === 'NODE');
    const firstLink = blocks.findIndex(b => b.type === 'LINK' && b.name !== 'DEFAULT');
    // nodes must come before the links that use them
    blocks.splice(lastNode >= 0 ? lastNode + 1 : firstLink >= 0 ? firstLink : blocks.length, 0, block);
    sel = {type: 'NODE', name};
    setTool('select');
    commit();
}

function addLink(a, b) {
    const name = uniqueName('LINK', a + '-' + b);
    blocks.push({type: 'LINK', name, lines: ['LINK ' + name, '\tNODES ' + a + ' ' + b, '']});
    sel = {type: 'LINK', name};
    setTool('select');
    commit();
}

// KEYPOS [scale] x y [title] and TIMEPOS x y [format]: move one, keeping its trailing text
function placeExtra(kind, scale, x, y) {
    const m = mapBlock();
    if (kind === 'timestamp') return set(m, 'TIMEPOS', [x, y, ...get(m, 'TIMEPOS').split(/\s+/).slice(2)].join(' ').trim());
    scale = scale || 'DEFAULT';
    const named = v => (/^-?\d+$/.test(v.split(/\s+/)[0]) ? 'DEFAULT ' + v : v).split(/\s+/);
    const lines = getAll(m, 'KEYPOS').map(named);
    const mine = lines.find(t => t[0] === scale);
    if (mine) mine.splice(1, 2, x, y);
    else lines.push([scale, x, y]);
    setAll(m, 'KEYPOS', lines.map(t => t.join(' ')));
}

function moveNode(block, dx, dy) {
    const pos = get(block, 'POSITION').split(/\s+/);
    const ref = pos.length === 3 ? pos.shift() + ' ' : ''; // "othernode dx dy" stays relative
    const [x, y] = pos.map(Number);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    set(block, 'POSITION', ref + Math.round(x + dx) + ' ' + Math.round(y + dy));
}

function rename(block, name) {
    if (!/^[^\s:]+$/.test(name) || name.toUpperCase() === 'DEFAULT') return setStatus('Names cannot contain spaces or colons.', true);
    if (find(block.type, name)) return setStatus('That name is already used.', true);
    const old = block.name;
    block.lines[0] = block.type + ' ' + name;
    block.name = name;
    if (block.type === 'NODE') {
        for (const l of real('LINK')) {
            const e = ends(l);
            if (e.some(t => endName(t) === old)) set(l, 'NODES', e.map(t => endName(t) === old ? name + t.slice(old.length) : t).join(' '));
        }
        for (const n of blocks.filter(b => b.type === 'NODE')) {
            const pos = get(n, 'POSITION').split(/\s+/);
            if (pos.length === 3 && pos[0] === old) set(n, 'POSITION', [name, pos[1], pos[2]].join(' '));
        }
    }
    sel = {type: block.type, name};
    commit();
}

function removeSelected() {
    const block = selBlock();
    if (!block) return;
    let gone = [block];
    if (block.type === 'NODE') {
        gone = gone.concat(real('LINK').filter(l => ends(l).some(t => endName(t) === block.name)));
        // nodes placed relative to this one keep their spot
        for (const n of real('NODE')) {
            const at = view.nodes.find(v => v.name === n.name);
            if (at && get(n, 'POSITION').split(/\s+/)[0] === block.name) set(n, 'POSITION', Math.round(at.x) + ' ' + Math.round(at.y));
        }
    }
    blocks = blocks.filter(b => !gone.includes(b));
    sel = null;
    commit();
}

// ---- properties panel ----------------------------------------------------------------

function field(block, label, key, {options, list, hint, id = 'f-' + key.toLowerCase()} = {}) {
    const current = get(block, key);
    let input;
    if (options) {
        input = h('select', {id});
        for (const o of options.includes(current) ? options : [...options, current]) input.append(h('option', {value: o}, o || '(not set)'));
    } else {
        input = h('input', {id, type: 'text', autocomplete: 'off', spellcheck: 'false'});
        if (list) input.setAttribute('list', list);
    }
    input.value = current;
    input.addEventListener('change', () => {
        if (!blocks.includes(block)) blocks.splice(1, 0, block); // a DEFAULT block made on first use; templates go first
        set(block, key, input.value.trim());
        commit(false);
    });
    return h('div', {class: 'field'}, h('label', {for: id}, label), input, hint && h('small', {}, hint));
}

function nameField(block) {
    const input = h('input', {id: 'f-name', type: 'text', autocomplete: 'off', spellcheck: 'false'});
    input.value = block.name;
    input.addEventListener('change', () => { rename(block, input.value.trim()); input.value = block.name; });
    return h('div', {class: 'field'}, h('label', {for: 'f-name'}, 'Name'), input);
}

function rawField(block) {
    const area = h('textarea', {id: 'rawblock', rows: '8', spellcheck: 'false'});
    area.value = block.lines.join('\n');
    area.addEventListener('change', () => {
        block.lines = area.value.split('\n');
        blocks = parse(serialize(blocks)); // the name, or even the number of items, may have changed
        commit();
    });
    return h('details', {}, h('summary', {}, 'Config lines for this ' + (block.type === 'MAP' ? 'map' : block.type.toLowerCase())),
        h('label', {for: 'rawblock', class: 'sr'}, 'Config lines'), area,
        h('small', {}, 'Anything the fields above do not cover can be typed here.'));
}

function speed(bps) {
    for (const [unit, size] of [['G', 1e9], ['M', 1e6], ['K', 1e3]]) if (bps >= size && bps % size === 0) return bps / size + unit;
    return String(bps);
}

// search box listing devices; with onPort set, a device opens its port list
function picker(onDevice, onPort) {
    const q = h('input', {type: 'search', placeholder: 'Search devices', 'aria-label': 'Search devices'});
    const list = h('ul', {class: 'results'});
    let timer;
    const fail = e => setStatus(e.message, true);
    const search = () => {
        clearTimeout(timer);
        timer = setTimeout(async () => {
            const {devices} = await api('devices', {q: q.value.trim()});
            list.replaceChildren(...devices.map(d => h('li', {}, button(d.sysName && d.sysName !== d.hostname ? d.hostname + ' (' + d.sysName + ')' : d.hostname,
                () => (onPort ? showPorts(d).catch(fail) : onDevice(d))))));
            if (!devices.length) list.append(h('li', {}, 'No devices match.'));
        }, 200);
    };
    async function showPorts(device) {
        const {ports} = await api('ports', {device: device.device_id});
        q.value = '';
        q.placeholder = 'Filter ports on ' + device.hostname;
        q.setAttribute('aria-label', q.placeholder);
        q.oninput = draw;
        function draw() {
            const f = q.value.trim().toLowerCase();
            const shown = ports.filter(p => [p.ifName, p.ifDescr, p.ifAlias].join(' ').toLowerCase().includes(f));
            list.replaceChildren(...shown.map(p => h('li', {}, button((p.ifName || p.ifDescr) + (p.ifAlias ? ' \u2013 ' + p.ifAlias : ''), () => onPort(device, p)))));
            if (!shown.length) list.append(h('li', {}, 'No ports match.'));
        }
        draw();
        q.focus();
    }
    q.oninput = search;
    search();
    return h('div', {class: 'picker'}, q, list);
}

function useOverlib() {
    if (get(mapBlock(), 'HTMLSTYLE').toLowerCase() !== 'overlib') set(mapBlock(), 'HTMLSTYLE', 'overlib'); // graphs on hover need it
}

function nodePanel(b) {
    const pick = h('details', {}, h('summary', {}, 'Link to a LibreNMS device'));
    pick.addEventListener('toggle', () => {
        if (!pick.open || pick.querySelector('.picker')) return;
        pick.append(picker(d => {
            set(b, 'LABEL', d.hostname);
            set(b, 'INFOURL', base + 'device/device=' + d.device_id + '/');
            set(b, 'OVERLIBGRAPH', base + 'graph.php?height=100&width=512&device=' + d.device_id + '&type=device_bits&legend=no');
            useOverlib();
            commit();
        }));
    });
    return [h('h2', {}, 'Node'), nameField(b),
        field(b, 'Label', 'LABEL'),
        field(b, 'Position', 'POSITION', {hint: 'x y, or another node\u2019s name then an offset'}),
        field(b, 'Icon', 'ICON', {list: 'imagelist'}),
        pick,
        field(b, 'Click goes to', 'INFOURL'),
        field(b, 'Hover graph', 'OVERLIBGRAPH'),
        rawField(b),
        button('Delete node and its links', removeSelected, 'danger')];
}

function linkPanel(b) {
    const names = real('NODE').map(n => n.name);
    const e = ends(b);
    const endSelect = (i, label) => {
        const s = h('select', {id: 'f-end' + i});
        for (const n of names.includes(endName(e[i] || '')) ? names : ['', ...names]) s.append(h('option', {value: n}, n || '(choose)'));
        s.value = endName(e[i] || '');
        s.addEventListener('change', () => { const now = ends(b); now[i] = s.value; set(b, 'NODES', now.join(' ')); commit(false); });
        return h('div', {class: 'field'}, h('label', {for: 'f-end' + i}, label), s);
    };
    const graphs = h('input', {type: 'checkbox', id: 'p-graphs'}), append = h('input', {type: 'checkbox', id: 'p-append'});
    graphs.checked = true;
    const pick = h('details', {}, h('summary', {}, 'Pick a LibreNMS port'),
        h('label', {class: 'check'}, graphs, ' Also set the hover graph and click link'),
        h('label', {class: 'check'}, append, ' Add to the current data source (aggregate)'));
    pick.addEventListener('toggle', () => {
        if (!pick.open || pick.querySelector('.picker')) return;
        pick.append(picker(null, (d, p) => {
            const target = './' + d.hostname + '/port-id' + p.port_id + '.rrd:INOCTETS:OUTOCTETS';
            set(b, 'TARGET', append.checked && get(b, 'TARGET') ? get(b, 'TARGET') + ' ' + target : target);
            if (!append.checked && p.ifSpeed > 0) set(b, 'BANDWIDTH', speed(Number(p.ifSpeed)));
            if (graphs.checked) {
                set(b, 'INFOURL', base + 'graphs/type=port_bits/id=' + p.port_id + '/');
                set(b, 'OVERLIBGRAPH', base + 'graph.php?height=100&width=512&id=' + p.port_id + '&type=port_bits&legend=no');
                useOverlib();
            }
            commit();
        }));
    });
    const bends = vias(b).length;
    return [h('h2', {}, 'Link'), nameField(b),
        endSelect(0, 'From'), endSelect(1, 'To'),
        field(b, 'Data source', 'TARGET', {hint: 'Usually an RRD file with its in and out fields'}),
        pick,
        field(b, 'Bandwidth', 'BANDWIDTH', {hint: 'For example 1G, or 1G 500M for in then out'}),
        field(b, 'Line width', 'WIDTH'),
        field(b, 'Click goes to', 'INFOURL'),
        field(b, 'Hover graph', 'OVERLIBGRAPH'),
        h('div', {class: 'row'}, button('Add a bend', () => setTool('via')),
            bends ? button('Remove ' + (bends > 1 ? bends + ' bends' : 'bend'), () => { setAll(b, 'VIA', []); commit(); }) : null),
        rawField(b),
        button('Delete link', removeSelected, 'danger')];
}

const fonts = ['', '1', '2', '3', '4', '5'];
const defaults = type => find(type, 'DEFAULT') || {type, name: 'DEFAULT', lines: [type + ' DEFAULT', '']};

function mapPanel(b) {
    const dl = defaults('LINK'), dn = defaults('NODE');
    const items = (type, label) => {
        const list = real(type);
        return list.length ? h('div', {}, h('h3', {}, label), h('ul', {class: 'results'}, ...list.map(i => h('li', {}, button(i.name, () => select({type, name: i.name})))))) : null;
    };
    return [h('h2', {}, 'Map'),
        field(b, 'Title', 'TITLE'),
        h('div', {class: 'row'}, field(b, 'Width', 'WIDTH'), field(b, 'Height', 'HEIGHT')),
        field(b, 'Background image', 'BACKGROUND', {list: 'imagelist'}),
        field(b, 'Page style', 'HTMLSTYLE', {options: ['', 'static', 'overlib'], hint: 'overlib shows graphs on hover'}),
        field(b, 'Image file', 'IMAGEOUTPUTFILE'),
        field(b, 'Page file', 'HTMLOUTPUTFILE'),
        h('div', {class: 'row'}, button('Place legend', () => setTool('legend')), button('Place timestamp', () => setTool('timestamp'))),
        h('small', {}, 'Once shown, the legend and timestamp can be dragged on the map.'),
        h('h3', {}, 'Style for every node and link'),
        field(dl, 'Link labels', 'BWLABEL', {options: ['', 'bits', 'percent', 'unformatted', 'none']}),
        field(dl, 'Arrow style', 'ARROWSTYLE', {options: ['', 'classic', 'compact']}),
        field(dl, 'Link width', 'WIDTH', {id: 'f-defwidth'}),
        h('div', {class: 'row'}, field(dn, 'Node font', 'LABELFONT', {options: fonts}),
            field(dl, 'Link font', 'BWFONT', {options: fonts}), field(b, 'Legend font', 'KEYFONT', {options: fonts})),
        rawField(b), items('NODE', 'Nodes'), items('LINK', 'Links'),
        button('Delete this map', removeMap, 'danger')];
}

function buildPanel() {
    const panel = $('panel');
    if (!mapName) return panel.replaceChildren(h('p', {}, 'Choose a map above, or make a new one.'));
    const b = selBlock();
    const parts = !b ? mapPanel(mapBlock()) : b.type === 'NODE' ? nodePanel(b) : linkPanel(b);
    if (b) parts.unshift(button('\u2190 Map settings', () => select(null), 'plain'));
    const list = h('datalist', {id: 'imagelist'}, ...images.map(i => h('option', {value: i})));
    panel.replaceChildren(...parts.filter(Boolean), list);
}

// ---- pointer and keyboard ------------------------------------------------------------

function point(e) {
    const r = $('overlay').getBoundingClientRect();
    return [Math.round(e.clientX - r.left), Math.round(e.clientY - r.top)];
}

$('overlay').addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    const [x, y] = point(e);
    const hit = e.target.closest('[data-type]');
    if (tool === 'node') return addNode(x, y);
    if (tool === 'legend' || tool === 'timestamp') {
        placeExtra(tool, 'DEFAULT', x, y);
        setTool('select');
        return commit();
    }
    if (tool === 'via') {
        const b = selBlock();
        if (b && b.type === 'LINK') setAll(b, 'VIA', [...vias(b), [x, y]].map(v => v.join(' ')));
        setTool('select');
        return commit();
    }
    if (e.target.dataset.extra !== undefined) {
        drag = {extra: view.extras[e.target.dataset.extra], el: e.target, x, y};
    } else if (e.target.dataset.via !== undefined) {
        drag = {via: Number(e.target.dataset.via), el: e.target, x, y};
    } else if (hit && hit.dataset.type === 'NODE') {
        const name = hit.dataset.name;
        if (tool === 'link') {
            if (linkFrom && linkFrom !== name) return addLink(linkFrom, name);
            linkFrom = name;
            setStatus('Now click the node it goes to.');
            return drawOverlay();
        }
        select({type: 'NODE', name});
        // select() redrew the overlay, so pick up the new element for this node
        drag = {node: name, el: [...$('overlay').querySelectorAll('g.node')].find(g => g.dataset.name === name), x, y};
    } else {
        return select(hit ? {type: 'LINK', name: hit.dataset.name} : null);
    }
    $('overlay').setPointerCapture(e.pointerId);
});

$('overlay').addEventListener('pointermove', e => {
    if (!drag) return;
    const [x, y] = point(e);
    drag.dx = x - drag.x;
    drag.dy = y - drag.y;
    if (Math.abs(drag.dx) + Math.abs(drag.dy) > 2) drag.moved = true;
    if (drag.moved && drag.el) drag.el.setAttribute('transform', 'translate(' + drag.dx + ',' + drag.dy + ')');
});

$('overlay').addEventListener('pointerup', () => {
    const d = drag, b = selBlock();
    drag = null;
    if (!d || !d.moved) return;
    if (d.extra) {
        // the legend hangs from its top left corner, the timestamp from its bottom left
        const [x1, y1, x2, y2] = d.extra.box;
        placeExtra(d.extra.kind, d.extra.name, Math.min(x1, x2) + d.dx, (d.extra.kind === 'legend' ? Math.min(y1, y2) : Math.max(y1, y2)) + d.dy);
        return commit();
    }
    if (!b) return;
    if (d.node) moveNode(b, d.dx, d.dy);
    else setAll(b, 'VIA', vias(b).map((v, i) => (i === d.via ? [v[0] + d.dx, v[1] + d.dy] : v).join(' ')));
    commit();
});

document.addEventListener('keydown', e => {
    const mod = e.metaKey || e.ctrlKey, key = e.key.toLowerCase();
    if (mod && key === 's') { e.preventDefault(); return save(); }
    if (e.target.matches('input, textarea, select')) return; // leave typing and native undo alone
    if (mod && key === 'z') { e.preventDefault(); return e.shiftKey ? step(redoStack, undoStack) : step(undoStack, redoStack); }
    if (key === 'escape') { setTool('select'); return select(null); }
    const b = selBlock();
    if (!b || e.target.closest('button, summary, a')) return;
    if (key === 'delete' || key === 'backspace') { e.preventDefault(); return removeSelected(); }
    const arrow = {arrowleft: [-1, 0], arrowright: [1, 0], arrowup: [0, -1], arrowdown: [0, 1]}[key];
    if (arrow && b.type === 'NODE') {
        e.preventDefault();
        const n = e.shiftKey ? 10 : 1;
        moveNode(b, arrow[0] * n, arrow[1] * n);
        commit(false);
        if ($('f-position')) $('f-position').value = get(b, 'POSITION');
    }
});

// ---- maps: list, open, new, save -------------------------------------------------------

const dirty = () => lastText !== savedText;
const okToLeave = () => !dirty() || confirm('This map has changes that are not saved. Discard them?');

function open(name, text) {
    mapName = name;
    blocks = parse(text);
    lastText = serialize(blocks);
    undoStack = [];
    redoStack = [];
    sel = null;
    view = emptyView();
    $('map').value = name;
    setTool('select');
    changed(true);
}

async function listMaps(current) {
    const {maps, writable} = await api('maps');
    $('map').replaceChildren(h('option', {value: ''}, maps.length ? 'Choose a map\u2026' : 'No maps yet'), ...maps.map(m => h('option', {value: m}, m)));
    $('map').value = current || '';
    if (!writable) setStatus('The configs folder is not writable by the web server, so maps cannot be saved.', true);
}

async function load(name) {
    try {
        const {config} = await api('load', {map: name});
        savedText = serialize(parse(config));
        open(name, config);
        history.replaceState(null, '', '?map=' + encodeURIComponent(name));
    } catch (e) { setStatus(e.message, true); }
}

async function save() {
    if (!mapName || !dirty()) return;
    try {
        await api('save', {}, {map: mapName, config: lastText});
        savedText = lastText;
        $('save').disabled = true;
        setStatus('Saved. The picture on the Weathermap page updates on the next poll.');
    } catch (e) { setStatus(e.message, true); }
}

async function removeMap() {
    if (!confirm('Delete ' + mapName + '? The map file is removed from the server. This cannot be undone.')) return;
    try {
        await api('delete', {}, {map: mapName});
        mapName = '';
        savedText = lastText = '';
        blocks = parse('');
        view = emptyView();
        $('image').removeAttribute('src');
        history.replaceState(null, '', location.pathname);
        await listMaps();
        changed(true);
        setStatus('Map deleted.');
    } catch (e) { setStatus(e.message, true); }
}

$('map').addEventListener('change', () => {
    if (!$('map').value || !okToLeave()) return void ($('map').value = mapName);
    load($('map').value);
});

$('new').addEventListener('click', async () => {
    if (!okToLeave()) return;
    let name = (prompt('Name for the new map (letters, numbers, dash, underscore):') || '').trim();
    if (!name) return;
    if (!name.endsWith('.conf')) name += '.conf';
    const stem = name.slice(0, -5);
    const config = ['WIDTH 800', 'HEIGHT 600', 'HTMLSTYLE overlib', 'TITLE ' + stem, 'IMAGEOUTPUTFILE output/' + stem + '.png', 'HTMLOUTPUTFILE output/' + stem + '.html', '', ''].join('\n');
    try {
        await api('save', {}, {map: name, config, create: true});
        await listMaps(name);
        await load(name);
    } catch (e) { setStatus(e.message, true); }
});

$('save').addEventListener('click', save);
$('undo').addEventListener('click', () => step(undoStack, redoStack));
$('redo').addEventListener('click', () => step(redoStack, undoStack));
for (const t of ['select', 'node', 'link']) $('tool-' + t).addEventListener('click', () => setTool(t));

$('text').addEventListener('click', () => {
    const on = $('rawmap').hidden;
    $('rawmap').hidden = !on;
    $('canvas').hidden = on;
    $('text').setAttribute('aria-pressed', String(on));
});
$('rawmap').addEventListener('change', () => { blocks = parse($('rawmap').value); commit(); });

window.addEventListener('beforeunload', e => { if (dirty()) e.preventDefault(); });

(async () => {
    buildPanel();
    try {
        images = (await api('images')).images;
        const wanted = new URLSearchParams(location.search).get('map');
        await listMaps();
        if (wanted) await load(wanted);
    } catch (e) { setStatus(e.message, true); }
})();
})();
