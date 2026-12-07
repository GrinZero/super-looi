import { expect, open, test } from "nsh/test";
import { encodeQrMatrix } from "./plugins/werewolf-judge/ui/QrCodeCanvas";
import { computeQrDrawRects } from "./ui/QrCodeCanvas";

function assertFinderPatternAt(
  matrix: boolean[][],
  topRow: number,
  leftCol: number,
): void {
  for (let dr = 0; dr < 7; dr += 1) {
    for (let dc = 0; dc < 7; dc += 1) {
      const isOuterRing = dr === 0 || dr === 6 || dc === 0 || dc === 6;
      const isInnerCore = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
      const expected = isOuterRing || isInnerCore;
      expect(matrix[topRow + dr]![leftCol + dc]).toBe(expected);
    }
  }
}

test("encodeQrMatrix produces ISO/IEC 18004 compliant finder patterns, separators, timing tracks, and deterministic multi-version matrices", () => {
  const sampleUrls = [
    "http://127.0.0.1:43120",
    "http://192.168.31.88:52814",
    "http://172.20.10.1:49152/?room=werewolf&lang=zh-CN",
    "http://192.168.100.205:60123/companion?session=abcdef0123456789abcdef0123456789&mode=6p_joy&v=2",
  ];

  for (const url of sampleUrls) {
    const matrixA = encodeQrMatrix(url);
    const matrixB = encodeQrMatrix(url);
    expect(matrixA).toEqual(matrixB);

    const n = matrixA.length;
    expect(n >= 21 && n <= 41).toBe(true);
    expect((n - 21) % 4).toBe(0);
    for (const row of matrixA) {
      expect(row.length).toBe(n);
    }

    // Three 7x7 finder patterns
    assertFinderPatternAt(matrixA, 0, 0);
    assertFinderPatternAt(matrixA, 0, n - 7);
    assertFinderPatternAt(matrixA, n - 7, 0);

    // White separator ring around top-left finder
    for (let i = 0; i < 8; i += 1) {
      expect(matrixA[7]![i]).toBe(false);
      expect(matrixA[i]![7]).toBe(false);
    }

    // Alternating timing pattern along row 6 and col 6 between separators
    for (let idx = 8; idx < n - 8; idx += 1) {
      expect(matrixA[6]![idx]).toBe(idx % 2 === 0);
      expect(matrixA[idx]![6]).toBe(idx % 2 === 0);
    }

    // Always-dark module at (4 * version + 9, 8) = (n - 8, 8)
    expect(matrixA[n - 8]![8]).toBe(true);
  }

  // Empty string and UTF-8 multibyte URLs encode cleanly; Versions 6-9 extend capacity to 230 UTF-8 bytes
  const emptyMatrix = encodeQrMatrix("");
  expect(emptyMatrix.length).toBe(21);
  assertFinderPatternAt(emptyMatrix, 0, 0);

  const utf8Matrix = encodeQrMatrix("http://192.168.1.8:8080/狼人杀房间");
  expect(utf8Matrix.length >= 25 && utf8Matrix.length <= 41).toBe(true);
  assertFinderPatternAt(utf8Matrix, 0, 0);

  const max134Matrix = encodeQrMatrix("x".repeat(134));
  expect(max134Matrix.length).toBe(41);

  const v7Matrix = encodeQrMatrix("x".repeat(154));
  expect(v7Matrix.length).toBe(45);
  assertFinderPatternAt(v7Matrix, 0, 0);
  // Version 7 BCH(18,6) version info = 0x07c94 placed in top-right (cols n-11..n-9, rows 0..5) and bottom-left (cols 0..5, rows n-11..n-9)
  const v7Bits = 0x07c94;
  for (let i = 0; i < 6; i += 1) {
    for (let j = 0; j < 3; j += 1) {
      const dark = ((v7Bits >>> (i * 3 + j)) & 1) !== 0;
      expect(v7Matrix[i]![45 - 11 + j]).toBe(dark);
      expect(v7Matrix[45 - 11 + j]![i]).toBe(dark);
    }
  }

  const v8Matrix = encodeQrMatrix("x".repeat(192));
  expect(v8Matrix.length).toBe(49);
  assertFinderPatternAt(v8Matrix, 0, 49 - 7);

  const v9Matrix = encodeQrMatrix("x".repeat(230));
  expect(v9Matrix.length).toBe(53);
  assertFinderPatternAt(v9Matrix, 53 - 7, 0);

  expect(encodeQrMatrix("x".repeat(300)).length).toBe(61);
  let oversizeErr: unknown = null;
  try {
    encodeQrMatrix("x".repeat(2954));
  } catch (error) {
    oversizeErr = error;
  }
  expect(Boolean(oversizeErr)).toBe(true);
  expect((oversizeErr as { code?: string }).code).toBe("ERR_QR_PAYLOAD_TOO_LONG");
});

test("computeQrDrawRects preserves uniform floating-point module size, covers all dark modules, and never intrudes on light modules or quiet zone", () => {
  const sampleCases: Array<{ url: string; expectedModules: number }> = [
    {
      url: "https://open.feishu.cn/page/launcher?user_code=TEST-0000&from=sdk&tp=sdk&source=super-looi&name=LOOI",
      expectedModules: 41,
    },
    {
      url: `https://applink.feishu.cn/client/web_url/open?mode=window&url=${encodeURIComponent(
        "https://open.feishu.cn/page/launcher?user_code=TEST-0000&from=sdk&tp=sdk&source=super-looi&name=LOOI",
      )}`,
      expectedModules: 49,
    },
    {
      url: `https://applink.larksuite.com/client/web_url/open?mode=window&url=${encodeURIComponent(
        "https://open.larksuite.com/page/launcher?user_code=TEST-0000&from=sdk&tp=sdk&source=super-looi&name=LOOI",
      )}`,
      expectedModules: 53,
    },
  ];

  for (const sample of sampleCases) {
    const matrix = encodeQrMatrix(sample.url);
    const n = matrix.length;
    expect(n).toBe(sample.expectedModules);

    for (const canvasSide of [130, 94]) {
      const rects = computeQrDrawRects(matrix, canvasSide, canvasSide);
      const quietModules = 4;
      const step = canvasSide / (n + quietModules * 2);
      const bleed = Math.min(0.25, step * 0.1);
      const minCoord = quietModules * step - 1e-6;
      const maxCoord = (n + quietModules) * step + 1e-6;

      const mainRects = rects.filter((rect) => Math.abs(rect.h - step) < 1e-6);
      const bridgeRects = rects.filter((rect) => Math.abs(rect.h - bleed * 2) < 1e-6);
      expect(mainRects.length).toBeGreaterThan(0);
      expect(mainRects.length + bridgeRects.length).toBe(rects.length);

      for (const rect of rects) {
        expect(rect.x).toBeGreaterThanOrEqual(minCoord);
        expect(rect.y).toBeGreaterThanOrEqual(minCoord);
        expect(rect.x + rect.w).toBeLessThanOrEqual(maxCoord);
        expect(rect.y + rect.h).toBeLessThanOrEqual(maxCoord);
      }

      for (let r = 0; r < n; r += 1) {
        for (let c = 0; c < n; c += 1) {
          const cx = (c + quietModules + 0.5) * step;
          const cy = (r + quietModules + 0.5) * step;
          const covered = rects.some(
            (rect) =>
              cx >= rect.x - 1e-9 &&
              cx <= rect.x + rect.w + 1e-9 &&
              cy >= rect.y - 1e-9 &&
              cy <= rect.y + rect.h + 1e-9,
          );
          expect(covered).toBe(matrix[r]![c]!);
        }
      }
    }
  }
});

async function runFullLandscapeMatch(variant: {
  colorScheme: "light" | "dark";
  reducedMotion: boolean;
}): Promise<void> {
  const app = await open("./WerewolfStageProbe.tsx", {
    width: 844,
    height: 390,
    locale: "zh-CN",
    colorScheme: variant.colorScheme,
    reducedMotion: variant.reducedMotion,
  });

  try {
    await app.waitUntil(() => app.shows("id:connection-settings"), { timeout: 10000 });
    expect(app.count("id:looi-face")).toBe(1);
    expect(app.shows("id:exit-plugin-stage")).toBe(false);

    // 1. Navigate to Plugins management space & inspect vision-person-tracker
    await app.press("id:connection-settings");
    await app.waitFor("id:nav-plugins");
    await app.press("id:nav-plugins");
    await app.waitFor("id:plugin-vision-person-tracker");
    await app.waitFor("id:plugin-werewolf-judge");

    await app.press("id:plugin-vision-person-tracker");
    await app.waitFor("id:vision-person-tracker-settings");
    expect(app.shows("id:vision-stream-status")).toBe(true);
    expect(app.shows("id:vision-companion-follow")).toBe(true);
    expect(app.shows("id:vision-actuator-mode")).toBe(true);
    expect(app.shows("id:vision-tracking-status")).toBe(true);
    expect(app.shows("id:vision-capture-portrait")).toBe(true);
    await app.press("id:vision-toggle-calibration");
    await app.waitFor("id:vision-camera-preview");
    await app.press("id:vision-capture-portrait");
    await app.waitFor("id:vision-captured-portrait");
    await app.press("id:vision-companion-follow");
    await app.waitUntil(
      () => app.shows("id:vision-commanded-turn") && app.shows("id:vision-commanded-pitch"),
      { timeout: 3000 },
    );

    // Leaving settings with both companion follow & calibration active closes calibration while keeping companion streaming
    await app.press("id:plugin-back-to-list");
    await app.waitFor("id:plugin-vision-person-tracker");
    await app.press("id:plugin-vision-person-tracker");
    await app.waitFor("id:vision-person-tracker-settings");
    expect(app.shows("id:vision-camera-preview")).toBe(false);
    expect(app.shows("id:vision-error-banner")).toBe(false);
    expect(app.texts()).toContain("纯眼神跟随");

    await app.press("id:vision-companion-follow");
    await app.press("id:vision-alpha-025");
    await app.press("id:vision-alpha-045");
    await app.press("id:plugin-back-to-list");

    // 2. Open werewolf-judge settings, verify tap-to-enlarge QR modal in SettingsView, then launch onto MorphableStage ("登上首屏开局")
    await app.waitFor("id:plugin-werewolf-judge");
    await app.press("id:plugin-werewolf-judge");
    await app.waitFor("id:werewolf-settings-view");
    expect(app.shows("id:werewolf-settings-faction-summary")).toBe(true);

    await app.press("id:werewolf-open-history");
    await app.waitFor("id:werewolf-history-page");
    await app.waitFor("text:还没有对局记录");
    expect(app.shows("text:完成一局后，就能回来复盘")).toBe(true);
    await app.press("id:werewolf-history-back");
    await app.waitUntil(() => !app.shows("id:werewolf-history-page"));
    await app.press("id:werewolf-open-history");
    await app.waitFor("id:werewolf-history-header-back");
    await app.press("id:werewolf-history-header-back");
    await app.waitUntil(() => !app.shows("id:werewolf-history-page"));
    await app.press("id:werewolf-open-history");
    await app.waitFor("id:werewolf-history-page");
    await app.back();
    await app.waitUntil(() => !app.shows("id:werewolf-history-page"));
    await app.waitFor("id:werewolf-launch-stage-btn");

    await app.press("id:werewolf-settings-toggle-lan");
    await app.waitFor("id:werewolf-settings-qr");
    await app.waitUntil(
      () => app.texts().some((txt) => /\d+\.\d+\.\d+\.\d+:\d+/.test(txt)),
      { timeout: 5000 },
    );
    expect(app.shows("id:werewolf-settings-qr-canvas")).toBe(true);
    await app.press("id:werewolf-settings-qr");
    await app.waitFor("id:werewolf-settings-qr-zoom-card");
    expect(app.shows("id:werewolf-settings-qr-zoom-canvas")).toBe(true);
    await app.press("id:werewolf-settings-qr-zoom-copy");
    await app.waitUntil(
      () => app.texts().includes("已复制链接"),
      { timeout: 3000 },
    );
    await app.press("id:werewolf-settings-qr-zoom-qr");
    await app.waitUntil(
      () => !app.shows("id:werewolf-settings-qr-zoom-card"),
      { timeout: 3000 },
    );
    await app.press("id:werewolf-settings-qr");
    await app.waitFor("id:werewolf-settings-qr-zoom-card");
    expect(app.texts().includes("已复制链接")).toBe(false);
    await app.press("id:werewolf-settings-qr-zoom-close");
    await app.waitUntil(
      () => !app.shows("id:werewolf-settings-qr-zoom-card"),
      { timeout: 3000 },
    );
    await app.press("id:werewolf-settings-toggle-lan");
    await app.waitUntil(() => !app.shows("id:werewolf-settings-qr"), {
      timeout: 3000,
    });

    await app.press("id:werewolf-launch-stage-btn");

    // Verify MorphableStage lobby mounted in landscape with persistent RobotFace
    await app.waitFor("id:werewolf-lobby-panel");
    expect(app.count("id:looi-face")).toBe(1);
    expect(app.shows("id:exit-plugin-stage")).toBe(true);
    // StageCapsule sits directly inside top bar alongside RobotFace without colliding with host controls
    expect(app.shows("id:werewolf-stage-capsule")).toBe(true);
    expect(app.shows("id:werewolf-capsule-phase")).toBe(true);
    await app.press("id:werewolf-lobby-open-history");
    await app.waitFor("text:返回大厅");
    await app.press("id:werewolf-history-back");
    await app.waitUntil(() => !app.shows("id:werewolf-history-page"));

    // 3. Select 6p_joy, toggle LAN Companion QR on to verify native LanRoomHost + QrCodeCanvas + tap-to-enlarge modal, then switch back to on_device
    await app.press("id:werewolf-preset-6p_joy");
    await app.press("id:werewolf-surface-lan_companion");
    await app.waitFor("id:werewolf-qr-card");
    await app.waitUntil(
      () => app.texts().some((txt) => /\d+\.\d+\.\d+\.\d+:\d+/.test(txt)),
      { timeout: 5000 },
    );
    expect(app.shows("id:werewolf-qr-canvas")).toBe(true);

    await app.press("id:werewolf-qr-card");
    await app.waitFor("id:werewolf-qr-card-zoom-card");
    expect(app.shows("id:werewolf-qr-card-zoom-canvas")).toBe(true);
    await app.press("id:werewolf-qr-card-zoom-close");
    await app.waitUntil(
      () => !app.shows("id:werewolf-qr-card-zoom-card"),
      { timeout: 3000 },
    );

    await app.press("id:werewolf-surface-on_device");
    await app.wait(120);

    // 4. Start Dealing & exercise Hold-to-Reveal privacy shield across seats 1..6
    await app.press("id:werewolf-start-dealing-btn");
    await app.waitFor("id:werewolf-dealing-panel");
    expect(app.shows("id:werewolf-stage-capsule")).toBe(true);
    expect(app.shows("id:werewolf-dealing-portrait-stage")).toBe(true);

    const wolfSeats: number[] = [];
    let witchSeat = 0;
    let seerSeat = 0;
    const villagerSeats: number[] = [];

    for (let seat = 1; seat <= 6; seat += 1) {
      expect(app.shows("id:werewolf-deal-masked-card")).toBe(true);
      expect(app.shows("id:werewolf-deal-role-card")).toBe(false);
      if (seat === 1 && app.shows("id:werewolf-capture-portrait-btn")) {
        await app.press("id:werewolf-capture-portrait-btn");
        await app.waitFor("id:werewolf-seat-portrait");
        expect(app.shows("id:werewolf-seat-portrait")).toBe(true);
      }

      // Hold-to-reveal: press & hold shield button, inspect role while held, then release (>=220ms) for 0ms instant mask!
      await app.dragAndHold("id:werewolf-deal-reveal-btn", { x: 0, y: 0 });
      await app.waitFor("id:werewolf-deal-role-card");

      const visibleTexts = app.texts();
      if (visibleTexts.includes("狼人")) {
        wolfSeats.push(seat);
      } else if (visibleTexts.includes("女巫")) {
        witchSeat = seat;
      } else if (visibleTexts.includes("预言家")) {
        seerSeat = seat;
      } else {
        villagerSeats.push(seat);
      }

      await app.wait(250);
      await app.drop();
      await app.waitFor("id:werewolf-deal-masked-card");
      expect(app.shows("id:werewolf-deal-role-card")).toBe(false);

      await app.press("id:werewolf-deal-confirm-btn");
      await app.wait(60);
    }

    expect(wolfSeats.length).toBe(2);
    expect(witchSeat > 0).toBe(true);
    expect(seerSeat > 0).toBe(true);
    expect(villagerSeats.length).toBe(2);

    // 5. Enter Night 1 -> Werewolf attack -> Witch poison Wolf #1 -> Seer check Wolf #2!
    await app.waitFor("id:werewolf-first-night-countdown");
    expect(app.shows("id:werewolf-stage-companion")).toBe(true);

    // Wait for the countdown and night intro to finish before opening the privacy gate.
    await app.waitUntil(() => app.shows("id:werewolf-night-gate-btn"), { timeout: 15000 });
    await app.press("id:werewolf-night-gate-btn");
    await app.waitFor("id:werewolf-night-unlocked-panel");

    // Wolves bite Villager #1 (keeping Witch & Seer alive)
    const bittenVillager = villagerSeats[0]!;
    await app.press(`id:werewolf-night-seat-${bittenVillager}`);
    await app.press("id:werewolf-wolf-submit-btn");

    // Witch turn: unlock privacy shield & poison Wolf #1!
    await app.waitUntil(() => app.shows("id:werewolf-night-gate-btn"), { timeout: 5000 });
    await app.press("id:werewolf-night-gate-btn");
    await app.waitFor("id:werewolf-night-unlocked-panel");
    const poisonedWolf = wolfSeats[0]!;
    await app.press(`id:werewolf-night-seat-${poisonedWolf}`);
    await app.press("id:werewolf-witch-poison-btn");

    // Seer turn: unlock privacy shield, inspect Wolf #2 -> verify "查杀 · 狼人阵营"!
    await app.waitUntil(() => app.shows("id:werewolf-night-gate-btn"), { timeout: 5000 });
    await app.press("id:werewolf-night-gate-btn");
    await app.waitFor("id:werewolf-night-unlocked-panel");
    const remainingWolf = wolfSeats[1]!;
    await app.press(`id:werewolf-night-seat-${remainingWolf}`);
    await app.press("id:werewolf-seer-check-btn");
    await app.waitFor("id:werewolf-seer-result-card");
    expect(app.texts().some((t) => t.includes("狼人"))).toBe(true);
    await app.press("id:werewolf-finish-seer-btn");

    // 6. Dawn Night-1 last words resolution -> Day Discussion tabletop stage
    await app.waitUntil(
      () =>
        app.shows("id:werewolf-finish-last-words-btn") ||
        app.shows("id:werewolf-tabletop-stage"),
      { timeout: 5000 },
    );
    while (app.shows("id:werewolf-finish-last-words-btn")) {
      await app.press("id:werewolf-finish-last-words-btn");
      await app.wait(80);
    }

    await app.waitFor("id:werewolf-tabletop-stage");
    expect(app.count("id:looi-face")).toBe(1);
    expect(app.shows("id:werewolf-stage-capsule")).toBe(true);
    expect(app.shows("id:werewolf-stage-companion")).toBe(true);

    // Pause/resume speaker timer and advance one speaker
    await app.press("id:werewolf-pause-timer-btn");
    await app.press("id:werewolf-pause-timer-btn");
    await app.press("id:werewolf-next-speaker-btn");

    // Verify Host Exit ("退出舞台") pauses match & releases stage, and settings CTA resumes cleanly
    await app.press("id:exit-plugin-stage");
    await app.waitUntil(() => !app.shows("id:exit-plugin-stage"), { timeout: 3000 });
    expect(app.count("id:looi-face")).toBe(1);

    await app.press("id:connection-settings");
    await app.waitFor("id:nav-plugins");
    await app.press("id:nav-plugins");
    if (!app.shows("id:werewolf-launch-stage-btn")) {
      await app.press("id:plugin-werewolf-judge");
    }
    await app.waitFor("id:werewolf-launch-stage-btn");
    await app.press("id:werewolf-launch-stage-btn");
    await app.waitFor("id:werewolf-tabletop-stage");

    // Tie the first elimination vote, then eliminate the remaining wolf in the runoff.
    await app.press("id:werewolf-start-voting-btn");
    await app.waitFor("id:werewolf-voting-panel");
    for (const [voter, target] of [
      [witchSeat, remainingWolf],
      [seerSeat, remainingWolf],
      [villagerSeats[1]!, witchSeat],
      [remainingWolf, witchSeat],
    ]) {
      await app.press(`id:werewolf-voter-${voter}`);
      await app.press(`id:werewolf-vote-target-${target}`);
    }
    await app.press("id:werewolf-finalize-votes-btn");
    await app.waitFor("id:werewolf-next-speaker-btn");
    await app.press("id:werewolf-next-speaker-btn");
    await app.press("id:werewolf-next-speaker-btn");
    await app.waitFor("id:werewolf-voting-panel");
    await app.press(`id:werewolf-voter-${seerSeat}`);
    await app.press(`id:werewolf-vote-target-${remainingWolf}`);
    await app.press(`id:werewolf-voter-${villagerSeats[1]}`);
    await app.press("id:werewolf-vote-abstain");
    await app.press("id:werewolf-finalize-votes-btn");

    // The terminal and the archive open the same replay.
    await app.waitFor("id:werewolf-gameover-panel");
    expect(app.shows("id:werewolf-winner-banner")).toBe(true);
    expect(app.shows("id:werewolf-role-reveal-grid")).toBe(true);
    expect(app.texts().some((t) => t.includes("好人阵营获胜"))).toBe(true);
    await app.press("id:werewolf-start-replay");
    await app.waitFor("id:werewolf-replay-view");
    expect(app.shows("id:werewolf-mvp-card")).toBe(true);
    await app.press("text:第 1 天 · 平票进 PK");
    await app.waitFor("text:第 1 天");
    await app.press("id:werewolf-replay-round-deal");
    await app.waitFor("text:本局座位与身份");
    await app.press("id:werewolf-replay-round-night-1");
    await app.waitFor("id:werewolf-replay-open-night-1");
    expect(app.shows("id:werewolf-replay-actions-night-1")).toBe(false);
    await app.press("id:werewolf-replay-open-night-1");
    await app.waitFor("id:werewolf-replay-actions-night-1");
    expect(app.texts().some((text) => text.includes("狼人阵营袭击了"))).toBe(true);
    await app.press("id:werewolf-replay-round-day-1");
    await app.waitFor("id:werewolf-replay-content");
    await app.scroll("id:werewolf-replay-content", 210);
    await app.press("id:werewolf-replay-ballot-exile-1");
    await app.scroll("id:werewolf-replay-content", 170);
    await app.waitFor("id:werewolf-replay-ballot-detail-exile-1");
    expect(app.shows("id:werewolf-replay-ballot-detail-exile_pk-1")).toBe(false);
    await app.scroll("id:werewolf-replay-content", 390);
    await app.press("id:werewolf-replay-ballot-exile_pk-1");
    await app.scroll("id:werewolf-replay-content", 190);
    await app.waitFor("id:werewolf-replay-ballot-detail-exile_pk-1");
    expect(app.texts().some((text) => text.includes("弃票"))).toBe(true);
    await app.press("id:werewolf-replay-back");
    await app.waitUntil(() => !app.shows("id:werewolf-history-page"));
    await app.press("id:werewolf-terminal-open-history");
    await app.waitFor("id:werewolf-history-list");
    await app.press("id:werewolf-history-open-record");
    await app.waitFor("id:werewolf-replay-view");
    await app.back();
    await app.waitFor("id:werewolf-history-list");
    await app.back();
    await app.waitUntil(() => !app.shows("id:werewolf-history-page"));

    await app.press("id:werewolf-play-again-btn");
    await app.waitFor("id:werewolf-lobby-panel");

    await app.press("id:exit-plugin-stage");
    await app.waitUntil(() => !app.shows("id:exit-plugin-stage"), { timeout: 3000 });
    expect(app.count("id:looi-face")).toBe(1);

    await app.press("id:connection-settings");
    await app.waitFor("id:nav-plugins");
    await app.press("id:nav-plugins");
    if (!app.shows("id:werewolf-open-history")) {
      await app.press("id:plugin-werewolf-judge");
    }
    await app.press("id:werewolf-open-history");
    await app.waitFor("id:werewolf-history-list");
    await app.waitFor("text:好人获胜");
    expect(app.shows("text:6人欢乐屠城")).toBe(true);
    expect(app.shows("text:第 1 天")).toBe(true);
    expect(app.shows("text:还没有对局记录")).toBe(false);
    await app.press("id:werewolf-history-open-record");
    await app.waitFor("id:werewolf-replay-view");
    await app.waitFor("text:这局点评已生成");
    await app.press("id:werewolf-replay-back");
    await app.waitFor("id:werewolf-history-list");
    await app.press("id:werewolf-history-record-menu");
    await app.press("id:werewolf-history-delete-action");
    await app.waitFor("id:werewolf-history-confirm-delete");
    await app.press("id:werewolf-history-confirm-delete");
    await app.waitFor("text:还没有对局记录");
    await app.press("id:werewolf-history-header-back");
    await app.waitFor("id:werewolf-settings-view");
  } finally {
    app.dispose();
  }
}

test(
  "Werewolf + Vision Person Tracker full landscape 844x390 E2E flow (Light theme, standard motion)",
  async () => {
    await runFullLandscapeMatch({ colorScheme: "light", reducedMotion: false });
  },
  180_000,
);

test(
  "Werewolf + Vision Person Tracker full landscape 844x390 E2E flow (Dark theme, reducedMotion)",
  async () => {
    await runFullLandscapeMatch({ colorScheme: "dark", reducedMotion: true });
  },
  120_000,
);

test(
  "Werewolf LAN Companion night peek drawer, secret ballot waiting UI & StageCapsule menu actions",
  async () => {
    const app = await open("./WerewolfStageProbe.tsx", {
      width: 844,
      height: 390,
      locale: "zh-CN",
      colorScheme: "light",
      reducedMotion: true,
    });

    try {
      await app.waitUntil(() => app.shows("id:connection-settings"), { timeout: 10000 });
      await app.press("id:connection-settings");
      await app.waitFor("id:nav-plugins");
      await app.press("id:nav-plugins");
      await app.waitFor("id:plugin-werewolf-judge");
      await app.press("id:plugin-werewolf-judge");
      await app.waitFor("id:werewolf-launch-stage-btn");
      await app.press("id:werewolf-launch-stage-btn");

      await app.waitFor("id:werewolf-lobby-panel");
      await app.press("id:werewolf-preset-6p_joy");
      await app.press("id:werewolf-surface-lan_companion");
      await app.waitFor("id:werewolf-qr-card");
      await app.press("id:werewolf-start-dealing-btn");
      await app.waitFor("id:werewolf-dealing-panel");

      expect(app.shows("id:werewolf-first-night-countdown")).toBe(false);
      for (let seat = 1; seat <= 6; seat += 1) {
        await app.press("id:werewolf-deal-confirm-btn");
        await app.wait(50);
      }

      await app.waitFor("id:werewolf-first-night-countdown");

      // LAN Companion keeps Night phase compact in a peek drawer while StageCapsule stays in top bar
      await app.waitUntil(() => app.shows("id:werewolf-night-lan-peek"), { timeout: 15000 });
      expect(app.shows("id:werewolf-stage-capsule")).toBe(true);

      // Wolf turn via host override
      await app.press("id:werewolf-lan-host-override-btn");
      await app.waitFor("id:werewolf-night-gate-btn");
      await app.press("id:werewolf-night-gate-btn");
      await app.waitFor("id:werewolf-wolf-empty-btn");
      await app.press("id:werewolf-wolf-empty-btn");

      // Witch turn via host override
      await app.waitUntil(() => app.shows("id:werewolf-lan-host-override-btn"), { timeout: 5000 });
      await app.press("id:werewolf-lan-host-override-btn");
      await app.waitFor("id:werewolf-night-gate-btn");
      await app.press("id:werewolf-night-gate-btn");
      await app.waitFor("id:werewolf-witch-pass-btn");
      await app.press("id:werewolf-witch-pass-btn");

      // Seer turn via host override
      await app.waitUntil(() => app.shows("id:werewolf-lan-host-override-btn"), { timeout: 5000 });
      await app.press("id:werewolf-lan-host-override-btn");
      await app.waitFor("id:werewolf-night-gate-btn");
      await app.press("id:werewolf-night-gate-btn");
      await app.waitFor("id:werewolf-night-seat-1");
      const checkSeat = [1, 2, 3, 4, 5, 6].find((s) =>
        app.enabled(`id:werewolf-night-seat-${s}`),
      )!;
      await app.press(`id:werewolf-night-seat-${checkSeat}`);
      await app.press("id:werewolf-seer-check-btn");
      await app.waitFor("id:werewolf-finish-seer-btn");
      await app.press("id:werewolf-finish-seer-btn");

      // Advance Day 1 -> check Self-Explode Dialog from StageCapsule [...] Menu during day_discussion
      await app.waitFor("id:werewolf-tabletop-stage");
      if (app.shows("id:werewolf-ack-dawn-btn")) {
        await app.press("id:werewolf-ack-dawn-btn");
      }
      await app.waitUntil(() => app.shows("id:werewolf-start-voting-btn"), { timeout: 5000 });

      await app.press("id:werewolf-more-menu-btn");
      await app.waitFor("id:werewolf-open-explode-btn");
      await app.press("id:werewolf-open-explode-btn");
      await app.waitFor("id:werewolf-explode-dialog");
      await app.press("id:werewolf-cancel-explode-btn");
      await app.waitUntil(() => !app.shows("id:werewolf-explode-dialog"), { timeout: 3000 });

      // Start Voting -> LAN secret ballot waiting screen masks targets and keeps finalize disabled until all votes arrive
      await app.press("id:werewolf-start-voting-btn");
      await app.waitFor("id:werewolf-voting-panel");

      expect(app.shows("id:werewolf-vote-progress-count")).toBe(true);
      expect(app.enabled("id:werewolf-finalize-votes-btn")).toBe(false);
      expect(app.texts()).toContain("等待全员投票");
      expect(app.shows("id:werewolf-vote-target-1")).toBe(false);

      await app.press("id:werewolf-lan-vote-override-btn");
      await app.waitFor("id:werewolf-lan-vote-back-btn");
      await app.press("id:werewolf-lan-vote-back-btn");
      await app.waitFor("id:werewolf-lan-vote-override-btn");

      // StageCapsule [...] Menu during voting exposes early-finalize & Abort AlertDialog confirm -> Lobby
      app.onDialog(() => "终止本局");
      await app.press("id:werewolf-more-menu-btn");
      await app.waitFor("id:werewolf-early-finalize-menu-btn");
      await app.waitFor("id:werewolf-abort-match-btn");
      await app.press("id:werewolf-abort-match-btn");
      await app.waitFor("id:werewolf-lobby-panel");
    } finally {
      app.dispose();
    }
  },
  120_000,
);

test(
  "Werewolf stage resilience: mute toggle, step-back deal, double-back exit, resumable pill, and settings reset",
  async () => {
    const app = await open("./WerewolfStageProbe.tsx", {
      width: 844,
      height: 390,
      locale: "zh-CN",
      colorScheme: "light",
      reducedMotion: true,
    });

    try {
      await app.waitUntil(() => app.shows("id:connection-settings"), { timeout: 10000 });
      await app.press("id:connection-settings");
      await app.waitFor("id:nav-plugins");
      await app.press("id:nav-plugins");
      await app.waitFor("id:plugin-werewolf-judge");
      await app.press("id:plugin-werewolf-judge");
      await app.waitFor("id:werewolf-launch-stage-btn");
      await app.press("id:werewolf-launch-stage-btn");
      await app.waitFor("id:werewolf-start-dealing-btn");
      await app.press("id:werewolf-start-dealing-btn");
      await app.waitFor("id:werewolf-dealing-panel");

      // Capsule voice controls: status + mute toggle
      await app.waitFor("id:werewolf-capsule-voice-status");
      await app.waitFor("id:werewolf-mute-speech-btn");
      await app.press("id:werewolf-mute-speech-btn");
      await app.waitFor("text:已静音");
      await app.waitFor("取消静音");

      // Deal confirmation and step_back_deal rewind
      await app.press("id:werewolf-deal-confirm-btn");
      await app.waitFor("id:werewolf-step-back-deal-btn");
      await app.press("id:werewolf-step-back-deal-btn");
      await app.waitUntil(
        () =>
          app.shows("text:1号玩家") &&
          app.shows("text:你的身份已遮蔽") &&
          app.shows("text:记住了，下一位") &&
          !app.shows("text:上一位"),
        { timeout: 3000 },
      );

      // Double-back exit confirmation preserves match and shows home resumable pill
      await app.back();
      await app.waitFor("text:再按一次返回收起舞台（对局进度已自动保存）");
      expect(app.shows("text:记住了，下一位")).toBe(true);
      await app.back();
      await app.waitFor("id:stage-resumable-pill");
      expect(app.shows("text:记住了，下一位")).toBe(false);

      // One-tap resume restores active dealing stage
      await app.press("id:stage-resumable-pill");
      await app.waitFor("id:werewolf-dealing-panel");

      // Settings resumable banner and double-tap reset confirmation
      await app.press("id:connection-settings");
      await app.waitFor("id:nav-plugins");
      await app.press("id:nav-plugins");
      await app.waitUntil(
        () =>
          app.shows("id:werewolf-settings-resumable-banner") ||
          app.shows("id:plugin-werewolf-judge"),
        { timeout: 5000 },
      );
      if (app.shows("id:plugin-werewolf-judge")) {
        await app.press("id:plugin-werewolf-judge");
      }
      await app.waitFor("id:werewolf-settings-resumable-banner");
      await app.waitFor("id:werewolf-exit-idle-btn");
      await app.press("id:werewolf-exit-idle-btn");
      await app.waitFor("text:再点确认结束对局");
      await app.press("id:werewolf-exit-idle-btn");
      await app.waitFor("text:登上首屏开局");

      await app.press("id:werewolf-launch-stage-btn");
      await app.waitFor("id:werewolf-start-dealing-btn");
      await app.press("id:werewolf-start-dealing-btn");
      for (let seat = 1; seat <= 9; seat += 1) {
        await app.waitFor(`text:${seat}号玩家`);
        await app.press("id:werewolf-deal-confirm-btn");
      }
      await app.waitFor("id:werewolf-first-night-countdown");
      expect(app.shows("text:秒后进入首夜")).toBe(true);
      expect(app.shows("text:说「开始游戏」可提前入夜")).toBe(true);
      expect(app.shows("text:天黑请闭眼 · 进入首夜")).toBe(false);
    } finally {
      app.dispose();
    }
  },
  120_000,
);

function assertUiHasNoChinese(
  app: Awaited<ReturnType<typeof open>>,
  stage: string,
): void {
  const cjk = /[\u4e00-\u9fff]/;
  const leaked = app.texts().filter((txt) => cjk.test(txt));
  expect(
    leaked,
    `Chinese text leaked at UI stage "${stage}": ${JSON.stringify(leaked)}`,
  ).toEqual([]);
}

test(
  "Werewolf full en-US dark landscape 844x390 E2E flow: Settings, 12P Guard + LAN QR, Dealing, Night, Day Chronicle, Voting, Replay & Zero Chinese Leakage",
  async () => {
    const app = await open("./WerewolfStageProbe.tsx", {
      width: 844,
      height: 390,
      locale: "en-US",
      colorScheme: "dark",
      reducedMotion: true,
    });

    try {
      await app.waitUntil(() => app.shows("id:connection-settings"), { timeout: 10000 });
      assertUiHasNoChinese(app, "home-standby");

      await app.press("id:connection-settings");
      await app.waitFor("id:nav-plugins");
      await app.press("id:nav-plugins");
      await app.waitFor("id:plugin-werewolf-judge");
      assertUiHasNoChinese(app, "plugins-list");

      await app.press("id:plugin-werewolf-judge");
      await app.waitFor("id:werewolf-settings-view");
      await app.waitFor("text:Launch Stage");
      assertUiHasNoChinese(app, "werewolf-settings");

      await app.press("id:werewolf-launch-stage-btn");
      await app.waitFor("id:werewolf-lobby-panel");
      await app.press("id:werewolf-preset-12p_guard");
      await app.waitFor("text:12P Guard");
      assertUiHasNoChinese(app, "lobby-12p-guard");

      await app.press("id:werewolf-surface-lan_companion");
      await app.waitFor("id:werewolf-qr-card");
      await app.waitUntil(
        () => app.texts().some((txt) => /\d+\.\d+\.\d+\.\d+:\d+/.test(txt)),
        { timeout: 5000 },
      );
      assertUiHasNoChinese(app, "lobby-lan-qr");

      await app.press("id:werewolf-preset-6p_joy");
      await app.press("id:werewolf-surface-on_device");
      await app.waitFor("text:6P Classic");
      assertUiHasNoChinese(app, "lobby-6p-on-device");

      await app.press("id:werewolf-start-dealing-btn");
      await app.waitFor("id:werewolf-dealing-panel");
      assertUiHasNoChinese(app, "dealing-start");

      const wolfSeats: number[] = [];
      let witchSeat = 0;
      let seerSeat = 0;
      const villagerSeats: number[] = [];

      for (let seat = 1; seat <= 6; seat += 1) {
        await app.waitFor("id:werewolf-deal-masked-card");
        await app.dragAndHold("id:werewolf-deal-reveal-btn", { x: 0, y: 0 });
        await app.waitFor("id:werewolf-deal-role-card");
        assertUiHasNoChinese(app, `dealing-reveal-seat-${seat}`);

        const visibleTexts = app.texts();
        if (visibleTexts.includes("Werewolf")) {
          wolfSeats.push(seat);
        } else if (visibleTexts.includes("Witch")) {
          witchSeat = seat;
        } else if (visibleTexts.includes("Seer")) {
          seerSeat = seat;
        } else {
          villagerSeats.push(seat);
        }

        await app.wait(250);
        await app.drop();
        await app.waitFor("id:werewolf-deal-masked-card");
        await app.press("id:werewolf-deal-confirm-btn");
        if (seat === 1) {
          await app.waitFor("id:werewolf-step-back-deal-btn");
          await app.press("id:werewolf-step-back-deal-btn");
          await app.waitFor("text:Player #1");
          assertUiHasNoChinese(app, "dealing-step-back");
          await app.press("id:werewolf-deal-confirm-btn");
        }
        await app.wait(50);
      }

      expect(wolfSeats.length).toBe(2);
      expect(witchSeat > 0).toBe(true);
      expect(seerSeat > 0).toBe(true);
      expect(villagerSeats.length).toBe(2);

      // Verify double-back resumable pill on Home in English, then resume
      await app.waitFor("id:werewolf-first-night-countdown");
      assertUiHasNoChinese(app, "first-night-countdown");
      await app.back();
      await app.waitFor("text:Press Back again to minimize stage (match saved)");
      await app.back();
      await app.waitFor("id:stage-resumable-pill");
      expect(app.texts().some((t) => t.startsWith("Werewolf · "))).toBe(true);
      expect(app.shows("text:Resume")).toBe(true);
      assertUiHasNoChinese(app, "home-resumable-pill");

      await app.press("id:stage-resumable-pill");
      await app.waitUntil(() => app.shows("id:werewolf-night-gate-btn"), { timeout: 15000 });
      assertUiHasNoChinese(app, "night-wolf-locked");

      // Night 1: Wolves bite Villager #1, Witch poisons Wolf #1, Seer checks Wolf #2
      await app.press("id:werewolf-night-gate-btn");
      await app.waitFor("id:werewolf-night-unlocked-panel");
      assertUiHasNoChinese(app, "night-wolf-unlocked");
      await app.press(`id:werewolf-night-seat-${villagerSeats[0]}`);
      await app.press("id:werewolf-wolf-submit-btn");

      await app.waitUntil(() => app.shows("id:werewolf-night-gate-btn"), { timeout: 5000 });
      await app.press("id:werewolf-night-gate-btn");
      await app.waitFor("id:werewolf-night-unlocked-panel");
      assertUiHasNoChinese(app, "night-witch-unlocked");
      await app.press(`id:werewolf-night-seat-${wolfSeats[0]}`);
      await app.press("id:werewolf-witch-poison-btn");

      await app.waitUntil(() => app.shows("id:werewolf-night-gate-btn"), { timeout: 5000 });
      await app.press("id:werewolf-night-gate-btn");
      await app.waitFor("id:werewolf-night-unlocked-panel");
      await app.press(`id:werewolf-night-seat-${wolfSeats[1]}`);
      await app.press("id:werewolf-seer-check-btn");
      await app.waitFor("id:werewolf-seer-result-card");
      expect(app.texts().some((t) => t.includes("Werewolf"))).toBe(true);
      assertUiHasNoChinese(app, "night-seer-result");
      await app.press("id:werewolf-finish-seer-btn");

      await app.waitUntil(
        () =>
          app.shows("id:werewolf-finish-last-words-btn") ||
          app.shows("id:werewolf-tabletop-stage"),
        { timeout: 5000 },
      );
      while (app.shows("id:werewolf-finish-last-words-btn")) {
        assertUiHasNoChinese(app, "leave-last-words");
        await app.press("id:werewolf-finish-last-words-btn");
        await app.wait(80);
      }

      await app.waitFor("id:werewolf-tabletop-stage");
      assertUiHasNoChinese(app, "day-discussion");

      // Open Public Chronicle Dialog in English
      await app.press("id:werewolf-open-chronicle-btn");
      await app.waitFor("id:werewolf-chronicle-dialog");
      assertUiHasNoChinese(app, "chronicle-dialog");
      await app.press("id:werewolf-chronicle-close-btn");
      await app.waitUntil(() => !app.shows("id:werewolf-chronicle-dialog"), { timeout: 3000 });

      // Voting -> Exile remaining Wolf #2 -> Game Over -> Replay
      await app.press("id:werewolf-start-voting-btn");
      await app.waitFor("id:werewolf-voting-panel");
      assertUiHasNoChinese(app, "day-voting");
      const remainingWolf = wolfSeats[1]!;
      for (const voter of [witchSeat, seerSeat, villagerSeats[1]!]) {
        await app.press(`id:werewolf-voter-${voter}`);
        await app.press(`id:werewolf-vote-target-${remainingWolf}`);
      }
      await app.press(`id:werewolf-voter-${remainingWolf}`);
      await app.press("id:werewolf-vote-abstain");
      await app.press("id:werewolf-finalize-votes-btn");

      await app.waitFor("id:werewolf-gameover-panel");
      expect(app.texts().some((t) => t.includes("Good Wins"))).toBe(true);
      assertUiHasNoChinese(app, "game-over");

      await app.press("id:werewolf-start-replay");
      await app.waitFor("id:werewolf-replay-view");
      expect(app.shows("id:werewolf-mvp-card")).toBe(true);
      assertUiHasNoChinese(app, "replay-overview");

      await app.press("id:werewolf-replay-round-deal");
      await app.waitFor("id:werewolf-replay-content");
      assertUiHasNoChinese(app, "replay-deal");

      await app.press("id:werewolf-replay-round-day-1");
      await app.waitFor("id:werewolf-replay-content");
      await app.scroll("id:werewolf-replay-content", 210);
      await app.waitFor("id:werewolf-replay-ballot-exile-1");
      await app.press("id:werewolf-replay-ballot-exile-1");
      await app.scroll("id:werewolf-replay-content", 170);
      await app.waitFor("id:werewolf-replay-ballot-detail-exile-1");
      assertUiHasNoChinese(app, "replay-day-ballot");

      await app.press("id:werewolf-replay-back");
      await app.waitUntil(() => !app.shows("id:werewolf-history-page"));
      await app.press("id:werewolf-play-again-btn");
      await app.waitFor("id:werewolf-lobby-panel");
      await app.press("id:werewolf-lobby-open-history");
      await app.waitFor("id:werewolf-history-list");
      await app.waitFor("text:6-Player Classic");
      assertUiHasNoChinese(app, "match-history");
      await app.press("id:werewolf-history-open-record");
      await app.waitFor("id:werewolf-replay-view");
      await app.waitFor("text:MVP: Player 3 (Seer) carried Good to victory!");
      assertUiHasNoChinese(app, "replay-mvp-ready");
    } finally {
      app.dispose();
    }
  },
  120_000,
);

