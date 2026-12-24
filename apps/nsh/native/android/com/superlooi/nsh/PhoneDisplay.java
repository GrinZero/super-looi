package com.superlooi.nsh;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.graphics.PixelFormat;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.ImageReader;
import android.net.Uri;
import android.os.Binder;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.Parcel;
import android.os.RemoteException;
import android.view.Display;
import java.io.Closeable;
import java.io.IOException;

/** ADB registers a display-only Binder with this DUMP-protected provider. */
public final class PhoneDisplay extends ContentProvider {
    private static final Uri URI = Uri.parse("content://com.superlooi.app.phone-display");
    private static volatile IBinder provider;
    private static final Binder PROCESS = new Binder();
    private static final int CREATE = IBinder.FIRST_CALL_TRANSACTION;
    private static final int RELEASE = CREATE + 1;

    @Override public boolean onCreate() { return true; }
    @Override public String getType(Uri uri) { return null; }
    @Override public Cursor query(Uri u, String[] p, String s, String[] a, String o) { return null; }
    @Override public Uri insert(Uri u, ContentValues v) { throw new UnsupportedOperationException(); }
    @Override public int delete(Uri u, String s, String[] a) { throw new UnsupportedOperationException(); }
    @Override public int update(Uri u, ContentValues v, String s, String[] a) { throw new UnsupportedOperationException(); }

    @Override public Bundle call(String method, String arg, Bundle extras) {
        if (Binder.getCallingUid() != 2000 || !"register".equals(method)) throw new SecurityException();
        IBinder candidate = extras.getBinder("display");
        if (provider != null && provider.isBinderAlive()) throw new IllegalStateException("显示服务已连接");
        provider = candidate;
        Bundle response = new Bundle();
        response.putBinder("client", PROCESS);
        return response;
    }

    static boolean available() {
        IBinder service = provider;
        return Build.VERSION.SDK_INT >= 35 && service != null && service.isBinderAlive();
    }

    private static boolean isolated(Display display) {
        // Display.FLAG_OWN_FOCUS and FLAG_STEAL_TOP_FOCUS_DISABLED on API 35.
        int required = (1 << 11) | (1 << 12);
        return display != null && display.isValid() && (display.getFlags() & required) == required;
    }

    static final class Lease implements Closeable {
        private final IBinder service = provider;
        final int id;

        Lease() throws IOException {
            if (service == null) throw new IOException("ADB 显示服务未连接");
            id = transact(CREATE, 0);
            if (id <= 0) throw new IOException("设备未提供独立焦点副屏");
        }

        private int transact(int code, int id) throws IOException {
            Parcel data = Parcel.obtain(), reply = Parcel.obtain();
            try {
                data.writeInt(id);
                if (!service.transact(code, data, reply, 0)) throw new IOException("显示服务拒绝请求");
                reply.readException();
                return reply.readInt();
            } catch (RemoteException | RuntimeException e) {
                throw new IOException(e);
            } finally {
                data.recycle();
                reply.recycle();
            }
        }

        boolean valid(Context context) {
            return service.isBinderAlive() && isolated(context.getSystemService(DisplayManager.class).getDisplay(id));
        }

        @Override public void close() throws IOException { transact(RELEASE, id); }
    }

    // Runs only in the ADB process. No input, app launch, pixel transfer or shell commands.
    private static final class DisplayBinder extends Binder {
        private final DisplayManager manager;
        private final int appUid;
        private VirtualDisplay virtual;
        private ImageReader sink;

        DisplayBinder(DisplayManager manager, int uid) {
            this.manager = manager;
            appUid = uid;
        }

        private int create() {
            release();
            sink = ImageReader.newInstance(1080, 1920, PixelFormat.RGBA_8888, 2);
            sink.setOnImageAvailableListener(reader -> {
                synchronized (DisplayBinder.this) {
                    if (reader != sink) return;
                    try (android.media.Image ignored = reader.acquireLatestImage()) {
                        // Drain frames locally without retaining pixels.
                    }
                }
            }, new Handler(Looper.getMainLooper()));
            int destroyOnRemoval = 1 << 8, trusted = 1 << 10, ownFocus = 1 << 14, noFocusSteal = 1 << 16;
            int flags = DisplayManager.VIRTUAL_DISPLAY_FLAG_PUBLIC | DisplayManager.VIRTUAL_DISPLAY_FLAG_OWN_CONTENT_ONLY
                    | trusted | destroyOnRemoval | ownFocus | noFocusSteal;
            virtual = manager.createVirtualDisplay("LOOI", 1080, 1920, 420, sink.getSurface(), flags);
            if (virtual == null || !isolated(virtual.getDisplay())) {
                release();
                return -1;
            }
            return virtual.getDisplay().getDisplayId();
        }

        synchronized void release() {
            if (virtual != null) virtual.release();
            if (sink != null) sink.close();
            virtual = null;
            sink = null;
        }

        @Override protected synchronized boolean onTransact(int code, Parcel data, Parcel reply, int flags) {
            if (getCallingUid() != appUid || (code != CREATE && code != RELEASE)) return false;
            int id = data.readInt();
            try {
                if (code == CREATE) id = create();
                else if (virtual != null && virtual.getDisplay().getDisplayId() == id) release();
                reply.writeNoException();
                reply.writeInt(id);
                return true;
            } catch (RuntimeException error) {
                release();
                throw error;
            }
        }
    }

    public static void main(String[] args) throws Exception {
        if (Build.VERSION.SDK_INT < 35) throw new IOException("Android 15+ required");
        Looper.prepareMainLooper();
        Class<?> thread = Class.forName("android.app.ActivityThread");
        Object instance = thread.getMethod("systemMain").invoke(null);
        Context system = (Context) thread.getMethod("getSystemContext").invoke(instance);
        Context shell = system.createPackageContext("com.android.shell", 0);
        int uid = shell.getPackageManager().getApplicationInfo("com.superlooi.app", 0).uid;
        DisplayBinder display = new DisplayBinder(shell.getSystemService(DisplayManager.class), uid);
        if (display.create() <= 0) throw new IOException("独立焦点副屏不可用");
        display.release();
        Bundle argsBundle = new Bundle();
        argsBundle.putBinder("display", display);
        Bundle result = register(argsBundle);
        result.getBinder("client").linkToDeath(() -> {
            display.release();
            System.exit(0);
        }, 0);
        Looper.loop();
    }

    // app_process is an external shell client, without a registered ApplicationThread.
    // Use the same provider lifecycle and actual shell identity as "adb shell content".
    private static Bundle register(Bundle args) throws Exception {
        Class<?> am = Class.forName("android.app.IActivityManager");
        Object manager = android.app.ActivityManager.class.getMethod("getService").invoke(null);
        String authority = URI.getAuthority();
        Binder token = new Binder();
        Object holder = am.getMethod("getContentProviderExternal", String.class, int.class, IBinder.class, String.class)
                .invoke(manager, authority, 0, token, "LOOI");
        if (holder == null) throw new IOException("LOOI provider unavailable");
        try {
            Object client = holder.getClass().getField("provider").get(holder);
            android.content.AttributionSource shell = new android.content.AttributionSource.Builder(android.os.Process.myUid())
                    .setPackageName("com.android.shell").build();
            return (Bundle) Class.forName("android.content.IContentProvider")
                    .getMethod("call", android.content.AttributionSource.class, String.class, String.class, String.class, Bundle.class)
                    .invoke(client, shell, authority, "register", null, args);
        } finally {
            am.getMethod("removeContentProviderExternal", String.class, IBinder.class).invoke(manager, authority, token);
        }
    }
}
