// Two panels shared by YouTube Research (youtube.html) and the Video Pipeline board (videos.html), v1 2027-01-02:
//   multiViewPanel: pick a multi-view version (with sample pictures), preview the angles in the chosen outfit, accept or decline.
//   conceptPanel:   make 1 to 3 thumbnail concepts for a video, then Make final or Discard.
// `api(method, path, body)` calls /api/yt under the current workspace. Every button that spends credits shows the price.
(() => {
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const money = n => `$${Number(n).toFixed(2)}`, many = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const OPEN = s => s === 'queued' || s === 'working';
  const css = document.createElement('style');
  css.textContent = `
  .ytp{--pl:var(--line,var(--border-strong));--pa:var(--acc,var(--accent));--pm:var(--mut,var(--ink-2));font-size:13.5px;line-height:1.45}
  .ytp [hidden]{display:none!important}
  .ytp .ypvers{display:grid;gap:8px} .ytp .ypver{display:block;border:1px solid var(--pl);border-radius:10px;padding:9px 11px;cursor:pointer}
  .ytp .ypver:has(:checked){outline:3px solid var(--pa);outline-offset:-1px} .ytp .ypver:focus-within{border-color:var(--pa)}
  .ytp .ypvh{display:flex;gap:8px;align-items:baseline;flex-wrap:wrap} .ytp .ypvh input{width:auto;margin:0} .ytp .ypvh .ypc{margin-left:auto;color:var(--pm);font-size:12.5px}
  .ytp .ypstrip{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:6px;margin-top:7px} .ytp figure{margin:0;min-width:0} .ytp figcaption{font-size:11.5px;color:var(--pm);margin-top:3px;line-height:1.3}
  .ytp .yppic{display:block;width:100%;aspect-ratio:16/9;border-radius:6px;overflow:hidden;background:color-mix(in srgb,var(--pm) 16%,transparent);position:relative}
  .ytp .yppic img{width:100%;height:100%;object-fit:cover;display:block} .ytp .yppic.ypcrop img{position:absolute;width:149.7%;height:149.7%;max-width:none;left:-24.85%;top:-1.95%}
  .ytp .yppic>span{position:absolute;inset:0;display:grid;place-items:center;text-align:center;padding:6px;font-size:12px;color:var(--pm)}
  .ytp .ypmine{border:1px solid var(--pl);border-radius:10px;padding:11px;margin-top:10px} .ytp .ypgrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:10px;margin:9px 0}
  .ytp .ypacts{display:flex;gap:7px;flex-wrap:wrap;margin-top:7px;align-items:center} .ytp .ypm{color:var(--pm);font-size:12.5px} .ytp .yperr{color:var(--bad,var(--blocked))} .ytp .ypgood{color:var(--ok,var(--good));font-weight:600}
  .ytp button{font:inherit;font-size:13px;font-weight:600;padding:6px 11px;border:1px solid var(--pl);border-radius:8px;background:none;color:inherit;cursor:pointer} .ytp button.ypp{background:var(--pa);border-color:var(--pa);color:#fff} .ytp button:disabled{opacity:.5;cursor:default}
  .ytp .ypshot{display:flex;flex-wrap:wrap;gap:12px;margin-top:10px} .ytp .ypshot+.ypshot{border-top:1px solid var(--pl);padding-top:12px} .ytp .ypside{display:flex;gap:12px;align-items:center;flex:1 1 300px;max-width:440px} .ytp .ypside .yppic{flex:1;min-width:0} .ytp .ypinfo{flex:1 1 170px;min-width:0}
  .ytp .ypscore{flex:0 0 72px;text-align:center;font-size:12px;line-height:1.25;color:var(--pm)} .ytp .ypscore b{display:block;font-size:30px;line-height:1.1;color:var(--ink,inherit);font-variant-numeric:tabular-nums}
  .ytp select{width:auto;max-width:100%;font:inherit;padding:6px 8px;border:1px solid var(--pl);border-radius:8px;background:transparent;color:inherit}
  .ytp button.ypon{outline:2px solid var(--pa);outline-offset:-1px} .ytp input.ypnote{width:100%;box-sizing:border-box;font:inherit;padding:8px 10px;border:1px solid var(--pl);border-radius:8px;background:transparent;color:inherit;margin:8px 0 2px}
  @media (max-width:520px){.ytp .ypstrip{grid-template-columns:repeat(2,minmax(0,1fr))}}`;
  document.head.append(css);

  const pic = (src, alt, crop, text) => `<${src ? `a href="${esc(src)}" target="_blank" rel="noopener"` : 'span'} class="yppic${crop ? ' ypcrop' : ''}">${src ? `<img src="${esc(src)}" alt="${esc(alt)}" loading="lazy">` : `<span>${esc(text || 'No picture')}</span>`}</${src ? 'a' : 'span'}>`;
  const score = (n, words) => `<div class="ypscore">${n !== null && n !== undefined ? `<b>${esc(n)}</b>${words}` : 'No vidIQ score'}</div>`;
  const busy = async (o, b, fn) => { b.disabled = true; try { await fn(); } catch (e) { o.toast(e.message, 8000); } finally { b.disabled = false; } };

  /** o: {api, toast, wake, est, on, layout, outfit, change}. Returns {state(), setOutfit(id)}; state().ready is false until the angles are accepted. */
  window.multiViewPanel = (box, o) => {
    let d = null, err = '', on = !!o.on, layout = o.layout, outfit = o.outfit, timer = null, turn = 0;
    box.classList.add('ytp');
    const lay = () => d?.layouts.find(l => l.id === layout);
    const need = () => lay()?.makes || [], view = a => d?.views[a], has = a => ['done', 'accepted'].includes(view(a)?.status);
    const ready = () => !on || (!!d && !!lay() && need().every(a => view(a)?.status === 'accepted'));
    const price = id => o.est?.multiview?.[id];
    const draw = () => {
      if (!d) { box.innerHTML = `<div class="ypm${err ? ' yperr' : ''}">${err ? `${esc(err)} <button type="button" data-reload>Try again</button>` : 'Loading camera angles…'}</div>`; return o.change?.(); }
      const fig = (src, name, crop, text, more = '') => `<figure>${pic(src, name, crop, text)}<figcaption>${esc(name)}</figcaption>${more}</figure>`;
      const option = (id, name, about, angles, cost) => `<label class="ypver"><span class="ypvh"><input type="radio" name="mvVersion" value="${id}" ${(on ? layout : '') === id ? 'checked' : ''}><b>${esc(name)}</b><span class="ypm">${esc(about)}</span>${cost ? `<span class="ypc">${cost}</span>` : ''}</span>
        <span class="ypstrip">${angles.map(a => `<figure><span class="yppic">${d.angles[a].sample ? `<img src="${esc(d.angles[a].sample)}" alt="Sample: ${esc(d.angles[a].name)}">` : '<span>No sample</span>'}</span><figcaption>${esc(d.angles[a].name)}</figcaption></figure>`).join('')}</span></label>`;
      let html = `<div class="ypvers" role="radiogroup" aria-label="Camera angles">${option('', 'One camera', 'The front view for the whole video.', ['front'], o.est ? `${money(o.est.cost)} on Runpod` : '')}
        ${d.layouts.map(l => option(l.id, `Multi-view ${l.name.toLowerCase()}`, l.about, [...new Set(l.order)], price(l.id) ? `about ${money(price(l.id).cost)} on Runpod` : '')).join('')}</div>
        <div class="ypm" style="margin-top:6px">The small pictures are samples from your test videos. Your own outfit is shown below once you pick a version.</div>`;
      if (on && lay()) {
        const miss = need().filter(a => !view(a) || view(a).status === 'failed'), making = need().filter(a => OPEN(view(a)?.status));
        const fresh = need().filter(a => view(a)?.status === 'done'), all = need().every(has);
        html += `<div class="ypmine"><b>${esc(lay().name)} in this outfit</b><div class="ypgrid">${[...new Set(lay().order)].map(a => {
          const x = d.angles[a], v = view(a);
          if (!x.made) return fig(d.outfit.image, x.name, a === 'close', '', `<div class="ypm">From the outfit photo, free</div>`);
          const text = !v ? 'Not made yet' : v.status === 'queued' ? (d.pc_online ? 'Starting…' : 'Waiting for your server') : v.status === 'working' ? 'Making it, up to 4 minutes…' : v.status === 'failed' ? v.error || 'It failed' : 'The picture could not be opened';
          return fig(v && has(a) ? v.image : null, x.name, false, text, v?.status === 'accepted' ? '<div class="ypgood">Accepted</div>' : v?.note ? `<div class="ypm">${esc(v.note)}</div>` : '')
            .replace('</figure>', `${has(a) ? `<div class="ypacts"><button type="button" data-again="${a}">Try again (${d.pic_credits} Kie credits)</button>${v.status === 'done' ? `<button type="button" data-drop="${v.id}">Discard</button>` : ''}</div>` : ''}</figure>`);
        }).join('')}</div>
        ${making.length ? '<div class="ypm">You can close this window. The previews wait here.</div>' : ''}
        ${ready() ? '<div class="ypgood">Angles accepted. The render uses exactly these pictures, and so will later videos in this outfit.</div>' : ''}
        <div class="ypacts">${miss.length ? `<button type="button" class="ypp" data-make>Preview ${many(miss.length, 'angle')} (${miss.length * d.pic_credits} Kie credits)</button>` : ''}
          ${fresh.length && all ? '<button type="button" class="ypp" data-accept>Accept these angles</button>' : ''}${ready() ? '' : '<button type="button" data-off>Use one camera instead</button>'}</div>
        <div class="ypm" style="margin-top:7px">These are still pictures: check the face, clothes and room.${lay().order.includes('three_quarter') ? ' In the side view your eyes can drift back to the camera once it moves.' : ''}</div></div>`;
      }
      box.innerHTML = html; o.change?.();
    };
    const load = async () => {
      const mine = ++turn; clearTimeout(timer);
      try { const r = await o.api('GET', `/views?outfit_id=${encodeURIComponent(outfit)}`); if (mine !== turn) return; d = r; err = ''; if (!lay()) layout = d.default_layout; }
      catch (e) { if (mine !== turn) return; if (!d) err = e.message; }
      draw(); poll();
    };
    const poll = () => { clearTimeout(timer); if (d && Object.values(d.views).some(v => OPEN(v.status))) timer = setTimeout(() => { if (box.isConnected) load(); }, 4000); };
    const started = async () => { Promise.resolve(o.wake?.()).then(load); await load(); };   // show it at once; waking the server can take a few seconds
    const make = async (views, again) => { await o.api('POST', '/views/make', { outfit_id: outfit, views, again }); await started(); };
    box.addEventListener('change', e => { if (e.target.name !== 'mvVersion') return; on = !!e.target.value; if (on) layout = e.target.value; draw(); box.querySelector('[name=mvVersion]:checked')?.focus({ preventScroll: true }); });
    box.addEventListener('click', e => {
      const b = e.target.closest('button'); if (!b) return; const x = b.dataset;
      if ('reload' in x) { err = ''; draw(); load(); }
      else if ('off' in x) { on = false; draw(); }
      else if ('make' in x) busy(o, b, () => make(need().filter(a => !view(a) || view(a).status === 'failed'), false));
      else if (x.again) busy(o, b, () => make([x.again], true));
      else if (x.drop) busy(o, b, async () => { await o.api('POST', `/views/${x.drop}/discard`, {}); await load(); });
      else if ('accept' in x) busy(o, b, async () => { try { await o.api('POST', '/views/accept', { ids: need().map(a => view(a).id) }); } finally { await load(); } });
    });
    draw(); load();
    return { state: () => ({ multiview: on, layout: on ? layout : null, ready: ready(), cost: on ? price(layout)?.cost : o.est?.cost }),
      setOutfit: id => { if (id === outfit) return; outfit = id; d = null; draw(); load(); } };
  };

  /** o: {api, toast, wake, record, finals}. With a record: the form and that video's concepts. Without: every video's concepts. */
  window.conceptPanel = (box, o) => {
    let d = null, err = '', count = 1, timer = null;
    box.classList.add('ytp');
    box.innerHTML = `${o.record ? `<form><div class="ypacts" role="group" aria-label="How many thumbnails"><span>How many?</span>${[1, 2, 3].map(n => `<button type="button" data-n="${n}">${n}</button>`).join('')}</div>
      <div class="ypacts" data-wear hidden><label>Clothes <select aria-label="Clothes in the thumbnail"></select></label><span class="yppic" style="width:112px"></span></div>
      <input class="ypnote" maxlength="500" placeholder="Optional: what you want, e.g. make me look surprised" aria-label="What you want in the thumbnail">
      <div class="ypacts"><button class="ypp" data-go></button><span class="ypm">Takes a few minutes. Your server does it, so you can close this window.</span></div></form>` : ''}<div data-list aria-live="polite"><div class="ypm">Loading…</div></div>`;
    const form = box.querySelector('form'), list = box.querySelector('[data-list]');
    const head = () => { if (!form) return;
      form.querySelectorAll('[data-n]').forEach(b => { const on = +b.dataset.n === count; b.classList.toggle('ypon', on); b.setAttribute('aria-pressed', on); });
      const run = d?.jobs.some(j => OPEN(j.status)), b = form.querySelector('[data-go]');
      b.textContent = run ? 'Being made…' : `Create ${many(count, 'thumbnail')}${d ? ` (${count * d.credits_each} vidIQ credits)` : ''}`; b.disabled = run || !d; };
    const wear = () => { const w = form?.querySelector('[data-wear]'); if (!w || !d?.clothes.length) return;   // filled once, so his pick survives a refresh
      const sel = w.querySelector('select');
      if (!sel.options.length) { sel.innerHTML = d.clothes.map((c, i) => `<option value="${esc(c.id)}">${i ? esc(c.name) : `${d.clothes_picked ? 'Same as the video' : 'Your default outfit'}: ${esc(c.name)}`}</option>`).join(''); sel.onchange = wear; w.hidden = false; }
      const c = d.clothes.find(x => x.id === sel.value);
      w.querySelector('.yppic').innerHTML = c?.image ? `<img src="${esc(c.image)}" alt="${esc(c.name)}">` : ''; };
    const draw = () => {
      head(); wear();
      if (!d) { list.innerHTML = `<div class="ypm yperr">${esc(err)}</div>`; return; }
      const finals = (d.finals || []).filter(j => j.status !== 'discarded');
      const use = (slot, data) => slot === 1 ? '<b class="ypm">Goes on YouTube</b>' : `<button type="button" data-use='${JSON.stringify(data)}'>Use on YouTube</button>${slot ? ` <span class="ypm">On the card, slot ${slot}</span>` : ''}`;
      const card = o.record && d.card?.some(s => s.url) ? `<div class="ypmine"><b>On this video's card</b><div class="ypgrid" style="grid-template-columns:repeat(3,minmax(0,1fr))">${d.card.map(s => `<figure>${pic(s.url, `Thumbnail in slot ${s.slot}`, false, s.slot === 1 ? 'Nothing picked yet' : 'Empty')}
          <figcaption>Slot ${s.slot}${s.score !== null ? ` · vidIQ ${esc(s.score)}` : ''}</figcaption>${s.url ? `<div class="ypacts">${use(s.slot === 1 ? 1 : null, { record_id: o.record, slot: s.slot })}</div>` : ''}</figure>`).join('')}</div></div>` : '';
      list.innerHTML = card + d.jobs.map(j => {
        const top = o.record ? '' : `<b>${esc(j.title)}</b> `;
        if (OPEN(j.status)) return `<div class="ypmine">${top}<div class="ypm">${j.status === 'queued' ? (d.pc_online ? 'Starting…' : 'Waiting for your server') : `${esc(j.stage || 'Working')}…`}${j.status === 'queued' ? ` <button type="button" data-drop="${j.id}">Cancel</button>` : ''}</div></div>`;
        if (j.status === 'failed') return `<div class="ypmine">${top}<div class="yperr">${esc(j.error || 'It failed')}</div><div class="ypacts"><button type="button" data-drop="${j.id}">Remove</button></div></div>`;
        return `<div class="ypmine">${top}${j.error ? `<div class="ypm">${esc(j.error)}</div>` : ''}<div>${j.concepts.map(c => `<div class="ypshot"><div class="ypside">${pic(c.image, c.label || 'Thumbnail concept', false, 'The picture could not be opened')}${score(c.score, 'vidIQ score')}</div>
          <div class="ypinfo"><b>${esc(c.label || 'Concept')}</b>${c.why ? `<div class="ypm">${esc(c.why)}</div>` : ''}
          <div class="ypacts"><button type="button" class="ypp" data-final="${j.id}" data-i="${c.i}" data-rec="${esc(j.record_id)}">Make final (${d.final_credits ? `about ${d.final_credits} ` : ''}Kie credits)</button><button type="button" data-drop="${j.id}" data-i="${c.i}" title="Hides it from this list. A picture on the card stays there.">Discard</button></div><div class="ypacts">${use(c.slot, { record_id: j.record_id, concept_job: j.id, concept_i: c.i })}</div></div></div>`).join('')}</div></div>`;
      }).join('') + (finals.length ? `<div class="ypmine"><b>Finals</b>${finals.map(f => `<div class="ypshot"><div class="ypside">${pic(f.image_url, 'Final thumbnail', false, OPEN(f.status) ? 'Making it…' : f.error || 'It failed')}${score(f.concept_score, 'vidIQ score of its concept')}</div><div class="ypinfo ypm">${esc(f.size_label)}${f.image_url ? '. Click it to open, then save it.' : ''}${f.image_url && f.size === 'yt' ? `<div class="ypacts">${use(f.slot, { record_id: f.record_id, final: f.id })}</div>` : ''}</div></div>`).join('')}</div>` : '');
      list.querySelectorAll('.yppic img').forEach(i => { i.onerror = () => { i.outerHTML = '<span>This link no longer opens</span>'; }; });
      if (!o.record) box.closest('[data-concepts]')?.toggleAttribute('hidden', !d.jobs.length);
    };
    const load = async () => {
      clearTimeout(timer);
      try { d = await o.api('GET', `/concepts${o.record ? `?record_id=${encodeURIComponent(o.record)}` : ''}`); } catch (e) { err = e.message; }
      draw();
      if (d && [...d.jobs, ...(d.finals || [])].some(j => OPEN(j.status))) clearTimeout(timer), timer = setTimeout(() => { if (box.isConnected) load(); }, 6000);
    };
    const started = async () => { Promise.resolve(o.wake?.()).then(load); await load(); };   // show it at once; waking the server can take a few seconds
    form?.addEventListener('submit', e => { e.preventDefault(); const b = form.querySelector('[data-go]'), note = form.querySelector('.ypnote');
      busy(o, b, async () => { await o.api('POST', '/concepts', { record_id: o.record, count, note: note.value, outfit_id: form.querySelector('[data-wear] select').value || undefined }); note.value = ''; await started(); }).then(head); });
    box.addEventListener('click', e => {
      const b = e.target.closest('button[type=button]'); if (!b) return; const x = b.dataset;
      if (x.n) { count = +x.n; head(); }
      else if (x.use) busy(o, b, async () => { const w = JSON.parse(x.use); let r = await o.api('POST', '/card-thumbs', w);
        if (r.full) { if (!confirm('All three slots on this card are full.\n\nPress OK to put this one on YouTube, move the current YouTube one to slot 3, and take the picture in slot 3 off the card. That picture stays in your storage.')) return;
          r = await o.api('POST', '/card-thumbs', { ...w, replace: 3 }); }
        o.toast('Done. This thumbnail goes on YouTube.', 4000); await load(); });
      else if (x.final) busy(o, b, async () => { await o.api('POST', '/thumbs', { record_id: x.rec, concept_job: +x.final, concept_i: +x.i, size: 'yt' }); o.toast('Making the final. It takes a minute or two.', 5000); o.finals?.(); await started(); });
      else if (x.drop) busy(o, b, async () => { await o.api('POST', `/concepts/${x.drop}/discard`, x.i === undefined ? {} : { i: +x.i }); await load(); });
    });
    head(); load();
    return { load };
  };
})();
