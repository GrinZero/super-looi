/**
 * Builds the self-contained HTML page loaded into the hidden persistent WKWebView.
 * Uses the official YouTube IFrame Player API with a >= 200x200 viewport and a valid
 * HTTPS app origin + strict-origin-when-cross-origin referrer policy (required by
 * YouTube to avoid Error 153 in iOS WKWebView).
 */
export const YOUTUBE_PLAYER_BASE_URL = "https://com.superlooi.app/";

export function buildYouTubeIframePlayerHtml(
  initialVideoId?: string,
  initialVolume = 85,
): string {
  const safeInitialVideoId = JSON.stringify(initialVideoId ?? "").replaceAll("<", "\\u003c");
  const safeInitialVolume = Math.max(0, Math.min(100, Math.round(initialVolume)));

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="referrer" content="strict-origin-when-cross-origin" />
  <style>
    html, body { margin: 0; padding: 0; width: 320px; height: 200px; background: #000; overflow: hidden; }
    #player { width: 320px; height: 200px; }
  </style>
</head>
<body>
  <div id="player"></div>
  <script>
    (function() {
      var player = null;
      var ready = false;
      var requestedPause = false;
      var initialVideoId = ${safeInitialVideoId};
      var initialVolume = ${safeInitialVolume};
      var pending = initialVideoId ? { videoId: initialVideoId, volume: initialVolume } : null;

      function post(payload) {
        try {
          if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.looiMediaPlayer) {
            window.webkit.messageHandlers.looiMediaPlayer.postMessage(payload);
          }
        } catch (_) {}
      }

      function applyPlay(videoId, volume) {
        if (!player || !ready) {
          pending = { videoId: videoId, volume: volume };
          return;
        }
        try {
          if (typeof player.unMute === 'function') {
            player.unMute();
          }
          if (typeof volume === 'number') {
            player.setVolume(Math.max(0, Math.min(100, Math.round(volume))));
          }
          player.loadVideoById({ videoId: String(videoId), startSeconds: 0 });
          player.playVideo();
        } catch (err) {
          post({ type: 'player_error', errorCode: -1, message: String(err && err.message || err) });
        }
      }

      window.__looiYt = {
        play: function(videoId, volume) {
          applyPlay(videoId, volume);
        },
        pause: function() {
          if (player && ready) {
            try { requestedPause = true; player.pauseVideo(); } catch (_) {}
          }
        },
        resume: function() {
          if (player && ready) {
            try {
              if (typeof player.unMute === 'function') player.unMute();
              player.playVideo();
            } catch (_) {}
          }
        },
        stop: function() {
          pending = null;
          if (player && ready) {
            try { player.stopVideo(); } catch (_) {}
          }
        },
        setVolume: function(volume) {
          if (player && ready) {
            try {
              if (typeof player.unMute === 'function' && Number(volume) > 0) player.unMute();
              player.setVolume(Math.max(0, Math.min(100, Math.round(Number(volume) || 0))));
            } catch (_) {}
          }
        }
      };

      window.onYouTubeIframeAPIReady = function() {
        try {
          var cfg = {
            height: '200',
            width: '320',
            playerVars: {
              autoplay: 1,
              controls: 0,
              disablekb: 1,
              enablejsapi: 1,
              fs: 0,
              modestbranding: 1,
              playsinline: 1,
              rel: 0,
              origin: window.location.origin
            },
            events: {
              onReady: function() {
                ready = true;
                post({ type: 'ready', videoId: pending && pending.videoId });
                if (pending) {
                  var next = pending;
                  pending = null;
                  if (typeof player.unMute === 'function') player.unMute();
                  if (typeof next.volume === 'number') {
                    player.setVolume(Math.max(0, Math.min(100, Math.round(next.volume))));
                  }
                  if (next.videoId === initialVideoId && initialVideoId) {
                    player.playVideo();
                  } else {
                    applyPlay(next.videoId, next.volume);
                  }
                }
              },
              onStateChange: function(ev) {
                var code = ev && typeof ev.data === 'number' ? ev.data : -99;
                var data = player && typeof player.getVideoData === 'function' ? player.getVideoData() : null;
                var title = data && typeof data.title === 'string' ? data.title : '';
                var videoId = data && typeof data.video_id === 'string' ? data.video_id : '';
                post({ type: 'state', stateCode: code, title: title, videoId: videoId, requestedPause: requestedPause });
                if (code === 2 || code === 1) requestedPause = false;
              },
              onError: function(ev) {
                var errCode = ev && typeof ev.data === 'number' ? ev.data : -1;
                var data = player && typeof player.getVideoData === 'function' ? player.getVideoData() : null;
                post({ type: 'player_error', errorCode: errCode, videoId: data && data.video_id });
              }
            }
          };
          if (initialVideoId) {
            cfg.videoId = initialVideoId;
          }
          player = new YT.Player('player', cfg);
        } catch (err) {
          post({ type: 'player_error', errorCode: -2, message: String(err && err.message || err) });
        }
      };

      var tag = document.createElement('script');
      tag.src = 'https://www.youtube.com/iframe_api';
      tag.onerror = function() {
        post({ type: 'player_error', errorCode: -3, message: 'Failed to load YouTube IFrame Player API' });
      };
      document.head.appendChild(tag);
    })();
  </script>
</body>
</html>`;
}
