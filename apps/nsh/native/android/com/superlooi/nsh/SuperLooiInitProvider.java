package com.superlooi.nsh;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.database.Cursor;
import android.net.Uri;

/**
 * Automatic process initializer registered via {@code [package.metadata.nsh.android]}.
 *
 * <p>Android executes {@link #onCreate()} before any {@code Activity.onCreate()} or
 * {@code NshView} construction, allowing native libraries and {@code ActivityLifecycleCallbacks}
 * to initialize without replacing the host {@code Application} subclass.
 */
public final class SuperLooiInitProvider extends ContentProvider {
    @Override
    public boolean onCreate() {
        SuperLooiHost.initialize(getContext());
        return true;
    }

    @Override
    public Cursor query(
            Uri uri, String[] projection, String selection, String[] selectionArgs, String sortOrder) {
        return null;
    }

    @Override
    public String getType(Uri uri) {
        return null;
    }

    @Override
    public Uri insert(Uri uri, ContentValues values) {
        return null;
    }

    @Override
    public int delete(Uri uri, String selection, String[] selectionArgs) {
        return 0;
    }

    @Override
    public int update(Uri uri, ContentValues values, String selection, String[] selectionArgs) {
        return 0;
    }
}
