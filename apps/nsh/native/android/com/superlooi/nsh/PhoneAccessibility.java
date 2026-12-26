package com.superlooi.nsh;

import android.accessibilityservice.AccessibilityService;
import android.content.Intent;
import android.graphics.Point;
import android.graphics.Rect;
import android.hardware.display.DisplayManager;
import android.os.Build;
import android.os.Bundle;
import android.view.Display;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

public final class PhoneAccessibility extends AccessibilityService {
    static volatile PhoneAccessibility service;

    @Override protected void onServiceConnected() { service = this; }
    @Override public void onAccessibilityEvent(AccessibilityEvent event) {}
    @Override public void onInterrupt() { PhoneBridge.interrupt("无障碍服务中断"); }
    @Override public boolean onUnbind(Intent intent) {
        service = null;
        PhoneBridge.interrupt("无障碍服务断开");
        return super.onUnbind(intent);
    }

    private AccessibilityNodeInfo target(int displayId, String app) {
        List<AccessibilityWindowInfo> windows = Build.VERSION.SDK_INT >= 30
                ? getWindowsOnAllDisplays().get(displayId) : getWindows();
        if (windows == null) return null;
        for (AccessibilityWindowInfo window : windows) {
            if (Build.VERSION.SDK_INT >= 30 && window.getDisplayId() != displayId) continue;
            if (!window.isFocused()) continue;
            if (window.getType() != AccessibilityWindowInfo.TYPE_APPLICATION) return null;
            AccessibilityNodeInfo root = window.getRoot();
            if (root != null && app.contentEquals(String.valueOf(root.getPackageName()))) return root;
        }
        return null;
    }

    static final class Snapshot {
        final String id = UUID.randomUUID().toString();
        final JSONObject data = new JSONObject();
        final JSONArray nodes = new JSONArray();
        final List<AccessibilityNodeInfo> targets = new ArrayList<>();
        final int window;
        final String app;

        Snapshot(AccessibilityNodeInfo root, Display display, String app) throws JSONException {
            this.app = app;
            window = root.getWindowId();
            Point size = new Point();
            display.getRealSize(size);
            data.put("app", app).put("displayId", display.getDisplayId()).put("rotation", display.getRotation())
                    .put("width", size.x).put("height", size.y).put("nodes", nodes);
            visit(root, null, 0);
        }

        private void visit(AccessibilityNodeInfo node, AccessibilityNodeInfo button, int depth) throws JSONException {
            if (node == null || depth > 40 || nodes.length() >= 350 || !node.isVisibleToUser()) return;
            if (node.isPassword()) throw new SecurityException("请手动处理密码");
            if (!app.equals(String.valueOf(node.getPackageName()))) return;
            if (node.isClickable() && node.isEnabled()) button = node;
            CharSequence label = node.getText();
            if (label == null || label.length() == 0) label = node.getContentDescription();
            String text = label == null ? "" : label.toString().trim();
            if (text.matches("(?is).*(验证码|支付|付款|密码|verification code|one.time password|passcode|password|payment).*")) {
                throw new SecurityException("请手动处理敏感页面");
            }
            String resource = node.getViewIdResourceName();
            if (!text.isEmpty() || resource != null || node.isEditable()) {
                Rect rect = new Rect();
                node.getBoundsInScreen(rect);
                boolean editable = node.isEditable() && node.isEnabled();
                nodes.put(new JSONObject().put("id", nodes.length()).put("text", text)
                        .put("resource", resource == null ? "" : resource)
                        .put("clickable", button != null).put("editable", editable)
                        .put("bounds", new JSONArray(new int[]{rect.left, rect.top, rect.right, rect.bottom})));
                targets.add(editable || button == null ? node : button);
            }
            for (int i = 0; i < node.getChildCount(); i++) visit(node.getChild(i), button, depth + 1);
        }

        void perform(JSONObject action, int minutes) throws JSONException {
            int index = action.getInt("nodeId");
            JSONObject node = nodes.getJSONObject(index);
            AccessibilityNodeInfo target = targets.get(index);
            String kind = action.getString("kind");
            boolean ok;
            if (kind.equals("tap") && node.getBoolean("clickable")
                    && node.getString("text").matches("(?i)计时器?|倒计时|timers?|[0-9]")) {
                ok = target.performAction(AccessibilityNodeInfo.ACTION_CLICK);
            } else if (kind.equals("setText") && node.getBoolean("editable")
                    && node.getString("resource").endsWith("/minutes")
                    && Integer.toString(minutes).equals(action.getString("value"))) {
                Bundle args = new Bundle();
                args.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, Integer.toString(minutes));
                ok = target.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args);
            } else throw new SecurityException("该操作未获授权");
            if (!ok) throw new IllegalStateException("控件未确认执行结果");
        }
    }

    Snapshot read(int displayId, String app) throws JSONException {
        Display display = getSystemService(DisplayManager.class).getDisplay(displayId);
        if (display == null || !display.isValid()) return null;
        AccessibilityNodeInfo root = target(displayId, app);
        return root == null ? null : new Snapshot(root, display, app);
    }
}
