// 오선 인식 (staff-demo.html과 index.html이 같이 쓴다)
//
// 쓰는 법: analyze(imageData, STAFF_DEFAULTS) → { staves, cuts, spacing, ... }
//   staves: 찾은 오선 묶음들 (위에서 아래 순서)
//   cuts:   자를 위치들 [{ y, clean }]. cuts[i] ~ cuts[i+1]이 i번째 오선의 조각
//           clean = false면 곧은 선으로는 내용을 피해서 자를 수 없었던 곳

// 기본값. 실제 악보로 데모에서 맞춰 본 값이다
const STAFF_DEFAULTS = {
  method: 'strips',    // 'strips' = 세로 띠(휜 오선 대응), 'global' = 전체 폭
  strips: 24,          // 세로 띠 개수
  autoThreshold: true, // 어둡기 기준을 Otsu로 자동으로
  threshold: 160,      // autoThreshold가 false일 때 쓰는 어둡기 기준
  lineRatio: 0.5,      // 가장 진한 행의 이 비율 이상이면 오선 줄
  quietRatio: 0.005,   // 폭의 이 비율 이하로 검으면 빈 행
};

// =====================================================================
//  오선 인식: 수평 투영(horizontal projection)
// =====================================================================
// 아이디어: 오선은 "가로로 길게 이어진 검은 줄"이다.
// 그래서 행(가로 한 줄)마다 검은 픽셀 수를 세면, 오선이 지나가는 행만 값이 유난히 크다.
// 이 행별 개수 배열이 "수평 투영"이다. 이걸로
//   1) 값이 큰 행들 → 오선 줄
//   2) 간격이 일정한 오선 줄 5개 → 오선 묶음(staff)
//   3) 오선 묶음 사이에서 값이 거의 0인 행들 → 빈 띠 → 여기를 자른다
// 를 차례로 찾는다.
//
// [전체 폭 방식] 이미지 폭 전체로 한 번 투영한다. 오선이 곧을 때는 잘 되지만,
// 휘거나 기울면 오선 한 줄이 여러 행에 퍼져서 투영의 봉우리가 뭉개진다.
//
// [세로 띠 방식] 이미지를 세로 띠 여러 개로 나눠, 띠마다 따로 투영한다.
// 띠 하나는 폭이 좁아서 그 안에서는 오선이 거의 곧다. 그래서 띠마다 오선 묶음을 찾고,
// 이웃한 띠끼리 높이가 비슷한 묶음을 이어 붙여 "휜 오선 하나"로 만든다.

// RGBA 픽셀 배열 → 밝기(0=검정, 255=흰색) 배열. 픽셀 하나당 1바이트
// imageData.data는 [R,G,B,A, R,G,B,A, ...] 순서의 1차원 바이트 배열이다
function toGray(imageData) {
  const { data } = imageData;
  const gray = new Uint8Array(imageData.width * imageData.height);
  for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
    if (data[p + 3] < 128) { gray[i] = 255; continue; } // 투명한 부분은 흰 종이로 본다
    // 사람 눈이 초록에 더 민감한 걸 반영한 가중 평균 (정수 연산)
    gray[i] = (data[p] * 299 + data[p + 1] * 587 + data[p + 2] * 114) / 1000;
  }
  return gray;
}

// Otsu 방법: 밝기 히스토그램을 "어두운 쪽 / 밝은 쪽" 두 무리로 나눌 때,
// 두 무리가 가장 뚜렷하게 갈리는(무리 사이 분산이 가장 큰) 경계값을 고른다
function otsuThreshold(gray) {
  const hist = new Uint32Array(256);
  for (const v of gray) hist[v]++;
  const total = gray.length;
  let sumAll = 0;
  for (let v = 0; v < 256; v++) sumAll += v * hist[v];

  let best = 128, bestVar = -1;
  let wB = 0, sumB = 0; // 경계 아래쪽(어두운 무리)의 개수와 밝기 합
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const meanB = sumB / wB;
    const meanF = (sumAll - sumB) / wF;
    const between = wB * wF * (meanB - meanF) ** 2;
    if (between > bestVar) { bestVar = between; best = t; }
  }
  return best + 1; // 이 값보다 어두우면 "검은 픽셀"
}

// [x0, x1) 열 범위에서 행마다 검은 픽셀 수 세기 = 수평 투영
function projection(gray, width, height, threshold, x0, x1) {
  const proj = new Uint32Array(height);
  for (let y = 0; y < height; y++) {
    let count = 0;
    const row = y * width;
    for (let x = x0; x < x1; x++) if (gray[row + x] < threshold) count++;
    proj[y] = count;
  }
  return proj;
}

// 조건을 만족하는 행이 연속된 구간들 [{y0, y1}] (y1 포함)
function runsWhere(length, test) {
  const runs = [];
  let start = -1;
  for (let y = 0; y <= length; y++) {
    const ok = y < length && test(y);
    if (ok && start < 0) start = y;
    if (!ok && start >= 0) { runs.push({ y0: start, y1: y - 1 }); start = -1; }
  }
  return runs;
}

// 투영에서 오선 줄 찾기: 가장 진한 행의 lineRatio 이상인 행들.
// 두께가 여러 픽셀인 오선은 연속된 행 여러 개로 나타나므로, 연속 구간 하나를 줄 하나로 친다
function findLines(proj, lineRatio) {
  let max = 0;
  for (const v of proj) if (v > max) max = v;
  const min = Math.max(1, max * lineRatio);
  const lines = runsWhere(proj.length, (y) => proj[y] >= min)
    .map((r) => ({ ...r, center: (r.y0 + r.y1) / 2 }));
  return { lines, max, min };
}

function gapsBetween(lines) {
  const gaps = [];
  for (let i = 1; i < lines.length; i++) gaps.push(lines[i].center - lines[i - 1].center);
  return gaps;
}

// 오선 간격 추정: 이웃한 오선 줄 사이 간격들 중 "가장 많이 나오는 값"(최빈값)
// 오선 하나 안의 간격 4개는 거의 같으므로, 전체 간격 중 가장 흔한 값이 오선 간격이다.
// 오선 묶음 사이 간격(훨씬 큼)은 드물어서 자연스럽게 걸러진다
function estimateSpacing(gaps) {
  const usable = gaps.filter((g) => g >= 3);
  if (usable.length === 0) return null;
  usable.sort((a, b) => a - b);
  // 각 간격 g에 대해 ±20% 안에 드는 간격이 몇 개인지 세서, 가장 많은 무리를 고른다.
  // 정렬해 두면 "g의 ±20% 범위"가 연속 구간이 되므로 두 포인터로 셀 수 있다
  let bestLo = 0, bestHi = 0, lo = 0, hi = 0;
  for (let i = 0; i < usable.length; i++) {
    const g = usable[i];
    while (usable[lo] < g * 0.8) lo++;
    while (hi + 1 < usable.length && usable[hi + 1] <= g * 1.2) hi++;
    if (hi - lo > bestHi - bestLo) { bestLo = lo; bestHi = hi; }
  }
  return usable[Math.floor((bestLo + bestHi) / 2)]; // 그 무리의 중앙값
}

// 오선 줄들을 오선 묶음으로: 간격이 오선 간격과 비슷하게 이어지는 줄들을 5개씩 묶는다
function groupStaves(lines, spacing, tolerance) {
  const staves = [];
  const flush = (run) => {
    while (run.length >= 5) staves.push(makeStaff(run.splice(0, 5), true));
    if (run.length >= 3) staves.push(makeStaff(run, false)); // 3~4줄: 하나를 놓친 듯한 불완전 오선
    // 1~2줄짜리는 오선이 아니라 밑줄·잇단음표 줄 같은 것으로 보고 버린다
  };
  let run = [];
  for (const line of lines) {
    const prev = run[run.length - 1];
    if (prev && Math.abs(line.center - prev.center - spacing) > spacing * tolerance) {
      flush(run);
      run = [];
    }
    run.push(line);
  }
  flush(run);
  return staves;
}

function makeStaff(lines, complete) {
  const top = lines[0].y0;
  const bottom = lines[lines.length - 1].y1;
  return { lines, complete, top, bottom, center: (top + bottom) / 2 };
}

// ---------- 전체 폭 방식 ----------
// 결과 모양을 세로 띠 방식과 맞춘다: 오선 하나 = 조각(segment) 여러 개. 여기선 조각이 폭 전체 하나
function detectGlobal(gray, W, H, threshold, opts) {
  const proj = projection(gray, W, H, threshold, 0, W);
  const { lines } = findLines(proj, opts.lineRatio);
  const spacing = estimateSpacing(gapsBetween(lines));
  const staves = spacing
    ? groupStaves(lines, spacing, 0.3).map((st) => ({
      top: st.top, bottom: st.bottom, center: st.center, complete: st.complete,
      segments: [{ x0: 0, x1: W, ...st }],
    }))
    : [];
  return { spacing, staves, strips: [{ x0: 0, x1: W, lines }] };
}

// ---------- 세로 띠 방식 ----------
function detectStrips(gray, W, H, threshold, opts) {
  // 1) 띠마다 투영해서 오선 줄 찾기
  const n = opts.strips;
  const strips = [];
  for (let s = 0; s < n; s++) {
    const x0 = Math.floor((W * s) / n);
    const x1 = Math.floor((W * (s + 1)) / n);
    const proj = projection(gray, W, H, threshold, x0, x1);
    strips.push({ x0, x1, lines: findLines(proj, opts.lineRatio).lines });
  }

  // 2) 오선 간격은 모든 띠의 간격을 모아서 한 번에 추정 (악보 한 장 안에서는 같으니까)
  const spacing = estimateSpacing(strips.flatMap((st) => gapsBetween(st.lines)));
  if (!spacing) return { spacing: null, staves: [], strips };

  // 3) 띠마다 오선 묶음 찾기
  for (const st of strips) {
    st.staves = groupStaves(st.lines, spacing, 0.3).map((f) => ({ ...f, x0: st.x0, x1: st.x1, strip: strips.indexOf(st) }));
  }

  // 4) 이웃한 띠끼리 이어 붙이기 (왼쪽 띠부터 차례로)
  //    지금 띠의 묶음마다, 최근 몇 띠 안에서 끝난 사슬 중 높이(center)가 가장 가까운 사슬에 붙인다.
  //    중간에 몇 띠쯤 못 찾았어도(음표가 빽빽해서 등) 이어지도록 MAX_SKIP 띠까지는 건너뛴다
  const MAX_SKIP = 3;
  const maxJump = spacing * 1.5; // 띠 하나 넘어갈 때 오선이 오르내릴 수 있는 최대 높이
  const chains = []; // { members: [띠별 묶음], last }
  strips.forEach((st, s) => {
    for (const f of st.staves) {
      let best = null;
      for (const ch of chains) {
        const gap = s - ch.last.strip;
        if (gap < 1 || gap > MAX_SKIP) continue;
        const d = Math.abs(ch.last.center - f.center);
        if (d <= maxJump * gap && (!best || d < best.d)) best = { ch, d };
      }
      if (best) { best.ch.members.push(f); best.ch.last = f; }
      else chains.push({ members: [f], last: f });
    }
  });

  // 5) 너무 짧은 사슬(띠 몇 개에서만 우연히 잡힌 것)은 버린다
  const minMembers = Math.max(2, Math.round(n * 0.25));
  const staves = chains
    .filter((ch) => ch.members.length >= minMembers)
    .map((ch) => {
      const full = ch.members.filter((m) => m.complete);
      // 위아래 범위는 5줄이 다 잡힌 조각으로만 잰다. 불완전 조각은 한 줄 어긋나 있을 수 있어서
      const ref = full.length ? full : ch.members;
      const top = Math.min(...ref.map((m) => m.top));
      const bottom = Math.max(...ref.map((m) => m.bottom));
      return {
        top, bottom, center: (top + bottom) / 2,
        complete: full.length >= ch.members.length / 2,
        segments: ch.members,
      };
    })
    .sort((a, b) => a.center - b.center);

  return { spacing, staves, strips };
}

// ---------- 자를 위치 ----------
// [from, to] 범위의 "빈 행" 연속 구간들 (길이 minLen 이상만)
function quietRuns(proj, from, to, quietMax, minLen) {
  return runsWhere(to - from + 1, (i) => proj[from + i] <= quietMax)
    .map((r) => ({ y0: from + r.y0, y1: from + r.y1, len: r.y1 - r.y0 + 1, mid: from + (r.y0 + r.y1) / 2 }))
    .filter((r) => r.len >= minLen);
}

function median(values) {
  const v = [...values].sort((a, b) => a - b);
  return v[Math.floor(v.length / 2)];
}

// [from, to] 범위에서 검은 픽셀이 가장 적은 행 (빈 띠가 없을 때의 차선책)
function leastInkRow(proj, from, to) {
  let best = from;
  for (let y = from; y <= to; y++) if (proj[y] < proj[best]) best = y;
  return best;
}

// 마지막 오선 아래에서, 자른 곳(cut) 바로 밑에 이어지는 가사 줄을 더 포함시킨다.
// 이미 포함된 마지막 글자 줄(기준 줄)과 비교해서
//   - 띄어진 간격이 좁고 (글자 줄 사이 간격 정도)
//   - 높이가 비슷하고 (기준의 1.6배 이하)
//   - 잉크 밀도가 비슷하면 (기준의 2배 이하. 검은 바탕 URL 상자 같은 건 훨씬 진하다)
// 같은 가사의 다음 줄로 본다. 가사를 빠뜨리는 쪽이 꼬리말이 따라오는 쪽보다 나쁘기 때문에 조건은 너그럽게 잡았다
function absorbTextLines(proj, from, height, cut, quietMax, spacing, minRun, pad) {
  // from 아래의 잉크 띠들 (minRun보다 짧은 틈은 글자 안의 틈으로 보고 붙인다)
  const bands = [];
  for (const r of runsWhere(height - from, (i) => proj[from + i] > quietMax)) {
    const y0 = from + r.y0, y1 = from + r.y1;
    const prev = bands[bands.length - 1];
    if (prev && y0 - prev.y1 - 1 < minRun) prev.y1 = y1;
    else bands.push({ y0, y1 });
  }
  const ink = (b) => { let s = 0; for (let y = b.y0; y <= b.y1; y++) s += proj[y]; return s / (b.y1 - b.y0 + 1); };
  const h = (b) => b.y1 - b.y0 + 1;
  let k = -1;
  for (let i = 0; i < bands.length; i++) if (bands[i].y1 < cut) k = i;
  if (k < 0) return cut;
  const ref = bands[k];
  if (h(ref) > spacing * 3) return cut; // 기준이 글자 줄이 아니라 오선 자체면(가사 없음) 건드리지 않는다
  const refInk = ink(ref);
  let lastKept = ref;
  for (let i = k + 1; i < bands.length; i++) {
    const b = bands[i];
    const gap = b.y0 - lastKept.y1 - 1;
    if (gap > Math.max(spacing * 1.5, h(ref) * 1.2) || h(b) > h(ref) * 1.6 || ink(b) > refInk * 2) break;
    lastKept = b;
  }
  if (lastKept === ref) return cut;
  const next = bands[bands.indexOf(lastKept) + 1];
  return Math.min(lastKept.y1 + 1 + pad, next ? next.y0 : height);
}

// 자를 위치 정하기
//  - 오선 묶음 사이: 두 번에 나눠 고른다.
//    1차: 그 틈에서 가장 긴 빈 띠. (윗 오선의 가사와 아랫 오선의 코드 사이가 보통 가장 넓게 비어 있다)
//    2차: 1차 결과들에서 "다음 오선 맨 윗줄 ~ 자른 곳" 거리의 중앙값을 구하고,
//         틈마다 그 거리에 가장 가까운 빈 띠로 다시 고른다.
//         한 악보 안에서는 코드 줄 높이가 같아서 이 거리가 대체로 일정하다.
//         그래서 셋잇단음표 표시 등 때문에 엉뚱한 빈 띠가 가장 길었던 틈을 다수결로 바로잡는다
//  - 첫 오선 위 / 마지막 오선 아래: 오선에서 바깥으로 나가며 처음 만나는 "충분히 긴" 빈 띠.
//    짧은 빈 띠(오선과 코드 사이 같은)는 건너뛴다. 제목·저작권 표시를 잘라 내기 위해서
// 휜 오선이라도, 곧은 가로선이 지나가는 행 전체가 비어 있으면 어느 띠에서도 내용을 침범하지 않는다.
// 그래서 자를 위치는 (오선이 있는 가로 범위 전체로 낸) 투영 하나로 찾으면 된다.
// clean = 그 행이 정말 비어 있는지. 아니면 곧은 선으로는 깨끗이 못 자른 것
function findCuts(proj, height, staves, spacing, quietMax) {
  const cuts = [];
  const pad = Math.round(spacing * 0.5);     // 내용에서 이만큼 띄워서 자른다
  const minRun = Math.max(2, Math.round(spacing * 0.4)); // 이보다 짧은 빈 띠는 글자 사이 틈으로 보고 무시
  const first = staves[0];
  const last = staves[staves.length - 1];

  // 오선 묶음 사이의 틈들. 1차로 가장 긴 빈 띠를 골라 두고, 거기서 두 가지 "전형적인 거리"를 잰다
  //   above = 다음 오선 맨 윗줄 - 자른 곳  (≈ 코드 줄 높이)
  //   below = 자른 곳 - 윗 오선 맨 아랫줄  (≈ 가사 줄 높이)
  const gaps = [];
  for (let i = 0; i + 1 < staves.length; i++) {
    const from = staves[i].bottom + 1;
    const to = staves[i + 1].top - 1;
    const runs = to > from ? quietRuns(proj, from, to, quietMax, minRun) : [];
    const longest = runs.reduce((a, b) => (!a || b.len > a.len ? b : a), null);
    gaps.push({ from, to, prevBottom: staves[i].bottom, nextTop: staves[i + 1].top, runs, first: longest });
  }
  const withRun = gaps.filter((g) => g.first);
  const offset = withRun.length ? median(withRun.map((g) => g.nextTop - g.first.mid)) : null;
  // 가장자리용: 내용의 끝을 잰다 (빈 띠의 가운데가 아니라)
  //   contentAbove = 다음 오선 맨 윗줄 - 빈 띠 아래끝  (≈ 코드 줄이 오선 위로 올라오는 높이)
  //   contentBelow = 빈 띠 위끝 - 윗 오선 맨 아랫줄    (≈ 가사가 오선 밑으로 내려가는 깊이)
  const contentAbove = withRun.length ? median(withRun.map((g) => g.nextTop - g.first.y1)) : null;
  const contentBelow = withRun.length ? median(withRun.map((g) => g.first.y0 - g.prevBottom)) : null;
  // 기준 위치에서 이만큼 안에 빈 띠가 없으면, 그 근처에서 잉크가 가장 적은 행을 자른다(깨끗하진 않음).
  // 멀리 있는 빈 띠를 고르면 가사가 엉뚱한 조각으로 넘어가 버리기 때문이다
  const reach = spacing * 1.5;

  // 가장자리(첫 오선 위 / 마지막 오선 아래) 자를 위치.
  // target = 내용(코드 줄 / 가사)이 끝날 것으로 예상되는 곳. 오선 사이에서 잰 전형적인 값으로 정한다.
  // 내용 쪽 끝이 target에 가장 가까운 빈 띠를 고른다. 빈 띠의 길이는 따지지 않으므로
  // 제목이 코드 바로 위에 붙어 있어도, URL 같은 꼬리말이 가사 바로 밑에 있어도 그 짧은 틈에서 자른다
  const edgeCut = (lo, hi, target, side) => {
    if (hi < lo) return side === 'top' ? Math.max(0, hi + 1) : Math.min(height, lo);
    const dist = (r) => Math.abs((side === 'top' ? r.y1 + 1 : r.y0) - target);
    const near = quietRuns(proj, lo, hi, quietMax, minRun).filter((r) => dist(r) <= reach);
    if (near.length) {
      const pick = near.reduce((a, b) => (dist(b) < dist(a) ? b : a));
      // 내용 쪽 끝에서 pad만큼만 띄운다 (나머지 여백은 버린다)
      return side === 'top' ? Math.max(pick.y0, pick.y1 + 1 - pad) : Math.min(pick.y1 + 1, pick.y0 + pad);
    }
    const t = Math.round(Math.min(hi, Math.max(lo, target)));
    return leastInkRow(proj, Math.max(lo, Math.round(t - reach)), Math.min(hi, Math.round(t + reach)));
  };

  // 오선이 하나뿐이라 전형적인 거리를 모를 때의 예전 방식:
  // 오선에서 바깥으로 나가며 처음 만나는 "충분히 긴" 빈 띠 (짧은 틈은 오선-코드 사이로 보고 건너뜀)
  const edgeRun = Math.round(spacing * 2.5);
  const scanTop = () => {
    for (let y = first.top - 1, len = 0; y >= 0; y--) {
      len = proj[y] <= quietMax ? len + 1 : 0;
      if (len >= edgeRun) return Math.max(0, y + len - 1 - pad);
    }
    return 0;
  };
  const scanBottom = () => {
    for (let y = last.bottom + 1, len = 0; y < height; y++) {
      len = proj[y] <= quietMax ? len + 1 : 0;
      if (len >= edgeRun) return Math.min(height, y - len + 1 + pad);
    }
    return height;
  };

  // 첫 오선 위
  cuts.push(contentAbove === null ? scanTop() : edgeCut(0, first.top - 1, first.top - contentAbove, 'top'));

  // 오선 묶음 사이
  for (const g of gaps) {
    if (g.to <= g.from) { cuts.push(g.from); continue; }
    if (offset === null) { cuts.push(leastInkRow(proj, g.from, g.to)); continue; }
    const target = Math.min(g.to, Math.max(g.from, g.nextTop - offset));
    const near = g.runs.filter((r) => Math.abs(r.mid - target) <= reach);
    if (near.length) {
      const pick = near.reduce((a, b) => (Math.abs(b.mid - target) < Math.abs(a.mid - target) ? b : a));
      cuts.push(Math.round(pick.mid));
    } else {
      const lo = Math.max(g.from, Math.round(target - reach));
      const hi = Math.min(g.to, Math.round(target + reach));
      cuts.push(leastInkRow(proj, lo, hi));
    }
  }

  // 마지막 오선 아래
  // 전형적인 가사 깊이만큼만 보면, 마지막 줄에만 있는 2·3절 가사가 잘려 나간다.
  // 그래서 자른 곳 바로 밑에 "가사 줄처럼 생긴" 띠가 이어지면 그것까지 포함한다
  let bottom = contentBelow === null ? scanBottom() : edgeCut(last.bottom + 1, height - 1, last.bottom + contentBelow, 'bottom');
  bottom = absorbTextLines(proj, last.bottom + 1, height, bottom, quietMax, spacing, minRun, pad);
  cuts.push(bottom);

  return cuts.map((y) => ({ y, clean: y <= 0 || y >= height || proj[y] <= quietMax }));
}

// 전체 과정. 결과 객체 하나로 돌려준다
function analyze(imageData, opts) {
  const t0 = performance.now();
  const { width: W, height: H } = imageData;
  const gray = toGray(imageData);
  const threshold = opts.autoThreshold ? otsuThreshold(gray) : opts.threshold;
  const det = opts.method === 'global'
    ? detectGlobal(gray, W, H, threshold, opts)
    : detectStrips(gray, W, H, threshold, opts);

  // 자를 위치는 "오선이 있는 가로 범위"만 보고 정한다.
  // 종이 가장자리 그림자나 옆에 찍힌 물건 때문에 빈 행이 하나도 없는 일을 막기 위해서
  let xMin = 0, xMax = W;
  if (det.staves.length) {
    xMin = Math.min(...det.staves.flatMap((st) => st.segments.map((g) => g.x0)));
    xMax = Math.max(...det.staves.flatMap((st) => st.segments.map((g) => g.x1)));
  }
  const cutProj = projection(gray, W, H, threshold, xMin, xMax);
  const quietMax = Math.max(0, Math.floor((xMax - xMin) * opts.quietRatio));
  const cuts = det.staves.length ? findCuts(cutProj, H, det.staves, det.spacing, quietMax) : [];

  let maxProj = 0;
  for (const v of cutProj) if (v > maxProj) maxProj = v;

  return {
    W, H, gray, threshold, ...det, xMin, xMax, cutProj, maxProj, quietMax, cuts,
    ms: performance.now() - t0,
  };
}

// ---------- 좌우 범위: 오선이 실제로 시작하고 끝나는 곳 ----------
// 띠 단위(폭의 1/24)로는 너무 거칠어서, 열(세로 한 줄) 하나하나를 본다.
// 열 x에서 "이 오선의 5줄 중 4줄 이상이 검은가"를 확인하고, 그런 열이 이어진 범위를 찾는다.
// 코드 글자나 가사는 5줄 위치에 동시에 걸치지 않으므로 오선만 골라진다.
// 결과는 모든 오선 중 가장 왼쪽 시작 ~ 가장 오른쪽 끝 (마지막 줄이 짧게 끝나는 곡이 있어서)
function staffHorizontalExtent(r) {
  const { gray, W, H, threshold, spacing } = r;
  const minRun = Math.max(3, Math.round(spacing));        // 이보다 짧게 이어진 건 잡음으로 본다
  const tol = Math.max(2, Math.round(spacing * 0.25));    // 휜 오선을 위해 줄 위치 위아래로 이만큼 여유
  let left = Infinity;
  let right = -Infinity;

  for (const staff of r.staves) {
    const segs = staff.segments.filter((s) => s.complete);
    if (!staff.complete || segs.length === 0) continue;
    // 열 x에서의 5줄 위치 = x를 덮는 띠의 조각. 그 띠에서 못 찾았으면 가장 가까운 띠의 조각
    const segAt = (x) => {
      let best = segs[0], bestD = Infinity;
      for (const s of segs) {
        const d = x < s.x0 ? s.x0 - x : x >= s.x1 ? x - s.x1 + 1 : 0;
        if (d < bestD) { bestD = d; best = s; }
      }
      return best;
    };

    let runStart = -1, first = -1, last = -1;
    for (let x = 0; x <= W; x++) {
      let ok = false;
      if (x < W) {
        let hits = 0;
        for (const line of segAt(x).lines) {
          for (let y = Math.max(0, line.y0 - tol); y <= Math.min(H - 1, line.y1 + tol); y++) {
            if (gray[y * W + x] < threshold) { hits++; break; }
          }
        }
        ok = hits >= 4;
      }
      if (ok && runStart < 0) runStart = x;
      if (!ok && runStart >= 0) {
        if (x - runStart >= minRun) { if (first < 0) first = runStart; last = x - 1; }
        runStart = -1;
      }
    }
    if (first >= 0) { left = Math.min(left, first); right = Math.max(right, last); }
  }
  return Number.isFinite(left) ? { x0: left, x1: right + 1 } : null;
}

// ---------- 위아래 여백 잘라내기 ----------
// [a, b) 구간에서 위아래의 빈 행을 걷어 낸다. 내용에서 pad만큼은 띄워 둔다
function trimRange(proj, quietMax, a, b, pad) {
  let t = a;
  while (t < b && proj[t] <= quietMax) t++;
  if (t >= b) return [a, b]; // 통째로 비어 있으면 그대로
  let u = b - 1;
  while (u > t && proj[u] <= quietMax) u--;
  return [Math.max(a, t - pad), Math.min(b, u + 1 + pad)];
}
