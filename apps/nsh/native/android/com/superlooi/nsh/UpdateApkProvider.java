package com.superlooi.nsh;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;
import java.io.File;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.util.regex.Pattern;

/** Read-only ContentProvider exposing staged `.apk` files strictly from `<cacheDir>/app-updates/`. */
public final class UpdateApkProvider extends ContentProvider {
    private static final String APK_MIME = "application/vnd.android.package-archive";
    private static final Pattern SAFE_NAME = Pattern.compile("^[A-Za-z0-9._-]{1,128}\\.apk$");
    private static final String[] DEFAULT_COLUMNS = {
        OpenableColumns.DISPLAY_NAME,
        OpenableColumns.SIZE
    };

    static String authorityFor(Context context) {
        return context.getPackageName() + ".update-apk";
    }

    static File updatesDirectory(Context context) throws IOException {
        File dir = new File(context.getCacheDir(), "app-updates");
        if (!dir.exists() && !dir.mkdirs()) {
            throw new IOException("ERR_ANDROID_CACHE_DIR: Failed to create app-updates cache dir");
        }
        return dir.getCanonicalFile();
    }

    static Uri uriForFile(Context context, File file) throws IOException {
        File dir = updatesDirectory(context);
        File canonical = file.getCanonicalFile();
        String name = canonical.getName();
        if (!SAFE_NAME.matcher(name).matches()) {
            throw new SecurityException("ERR_ANDROID_APK_PATH: Unsafe APK file name");
        }
        if (!dir.equals(canonical.getParentFile())) {
            throw new SecurityException("ERR_ANDROID_APK_PATH: APK outside app-updates cache");
        }
        return new Uri.Builder()
                .scheme("content")
                .authority(authorityFor(context))
                .appendPath(name)
                .build();
    }

    private File resolveApk(Uri uri) throws FileNotFoundException {
        Context context = getContext();
        if (context == null) {
            throw new FileNotFoundException("ERR_ANDROID_PROVIDER_CONTEXT: Missing provider context");
        }
        if (!authorityFor(context).equals(uri.getAuthority())) {
            throw new SecurityException("ERR_ANDROID_PROVIDER_AUTHORITY: Unexpected URI authority");
        }
        String name = uri.getLastPathSegment();
        if (name == null || uri.getPathSegments().size() != 1 || !SAFE_NAME.matcher(name).matches()) {
            throw new SecurityException("ERR_ANDROID_PROVIDER_PATH: Invalid APK URI segment");
        }
        try {
            File dir = updatesDirectory(context);
            File target = new File(dir, name).getCanonicalFile();
            if (!dir.equals(target.getParentFile()) || !target.isFile()) {
                throw new FileNotFoundException("ERR_ANDROID_APK_MISSING: " + name);
            }
            return target;
        } catch (IOException error) {
            FileNotFoundException fnf = new FileNotFoundException(error.getMessage());
            fnf.initCause(error);
            throw fnf;
        }
    }

    @Override
    public boolean onCreate() {
        return true;
    }

    @Override
    public String getType(Uri uri) {
        return APK_MIME;
    }

    @Override
    public Cursor query(Uri uri, String[] projection, String selection, String[] selectionArgs, String sortOrder) {
        File file;
        try {
            file = resolveApk(uri);
        } catch (FileNotFoundException error) {
            return new MatrixCursor(projection != null ? projection : DEFAULT_COLUMNS, 0);
        }
        String[] cols = projection != null && projection.length > 0 ? projection : DEFAULT_COLUMNS;
        Object[] row = new Object[cols.length];
        for (int i = 0; i < cols.length; i++) {
            String col = cols[i];
            if (OpenableColumns.DISPLAY_NAME.equals(col)) {
                row[i] = file.getName();
            } else if (OpenableColumns.SIZE.equals(col)) {
                row[i] = file.length();
            } else {
                row[i] = null;
            }
        }
        MatrixCursor cursor = new MatrixCursor(cols, 1);
        cursor.addRow(row);
        return cursor;
    }

    @Override
    public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        if (!"r".equals(mode)) {
            throw new SecurityException("ERR_ANDROID_PROVIDER_MODE: Read-only APK provider");
        }
        File file = resolveApk(uri);
        return ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY);
    }

    @Override
    public Uri insert(Uri uri, ContentValues values) {
        throw new UnsupportedOperationException("Read-only provider");
    }

    @Override
    public int delete(Uri uri, String selection, String[] selectionArgs) {
        throw new UnsupportedOperationException("Read-only provider");
    }

    @Override
    public int update(Uri uri, ContentValues values, String selection, String[] selectionArgs) {
        throw new UnsupportedOperationException("Read-only provider");
    }
}
