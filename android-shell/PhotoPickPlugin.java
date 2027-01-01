package tw.hiking3d.app;

import android.Manifest;
import android.content.ContentResolver;
import android.content.ContentUris;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.net.Uri;
import android.os.Build;
import android.provider.MediaStore;
import android.util.Base64;
import android.util.Size;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;

/**
 * Lists the pictures of the phone's album taken within a span of time, so that the app can offer exactly the ones
 * that belong to a recorded track. Numbers cross to the page as text: a whole number may otherwise arrive as an int.
 * Copied into the Android project by patch_android.py.
 */
@CapacitorPlugin(
    name = "PhotoPick",
    permissions = {
        @Permission(strings = { Manifest.permission.READ_MEDIA_IMAGES }, alias = "images33"),
        @Permission(strings = { Manifest.permission.READ_EXTERNAL_STORAGE }, alias = "images")
    }
)
public class PhotoPickPlugin extends Plugin {

    private String alias() {
        return Build.VERSION.SDK_INT >= 33 ? "images33" : "images";
    }

    /** from, to: milliseconds as text. Resolves { photos: [{ id, t, size }] }, oldest first, at most 300. */
    @PluginMethod
    public void list(PluginCall call) {
        if (getPermissionState(alias()) != PermissionState.GRANTED) {
            requestPermissionForAlias(alias(), call, "permDone");
            return;
        }
        doList(call);
    }

    @PermissionCallback
    private void permDone(PluginCall call) {
        if (getPermissionState(alias()) != PermissionState.GRANTED) {
            call.reject("denied");
            return;
        }
        doList(call);
    }

    private void doList(PluginCall call) {
        try {
            long from = Long.parseLong(call.getString("from", "0"));
            long to = Long.parseLong(call.getString("to", "0"));
            String taken = MediaStore.Images.Media.DATE_TAKEN;
            String modified = MediaStore.Images.Media.DATE_MODIFIED;
            String[] cols = { MediaStore.Images.Media._ID, taken, modified, MediaStore.Images.Media.SIZE };
            // a picture without a time of taking (one the app itself put into the album) goes by its file time, in seconds
            String sel = "(" + taken + " BETWEEN ? AND ?) OR ((" + taken + " IS NULL OR " + taken + " <= 0) AND " + modified + " BETWEEN ? AND ?)";
            String[] args = { String.valueOf(from), String.valueOf(to), String.valueOf(from / 1000), String.valueOf(to / 1000 + 1) };
            JSArray out = new JSArray();
            ContentResolver cr = getContext().getContentResolver();
            Cursor c = cr.query(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, cols, sel, args, modified + " ASC");
            if (c != null) {
                try {
                    while (c.moveToNext() && out.length() < 300) {
                        long t = c.isNull(1) ? 0 : c.getLong(1);
                        if (t <= 0) t = c.getLong(2) * 1000;
                        JSObject o = new JSObject();
                        o.put("id", String.valueOf(c.getLong(0)));
                        o.put("t", String.valueOf(t));
                        o.put("size", String.valueOf(c.getLong(3)));
                        out.put(o);
                    }
                } finally {
                    c.close();
                }
            }
            JSObject r = new JSObject();
            r.put("photos", out);
            call.resolve(r);
        } catch (Exception e) {
            call.reject(String.valueOf(e));
        }
    }

    private Uri uriOf(PluginCall call) {
        return ContentUris.withAppendedId(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, Long.parseLong(call.getString("id", "0")));
    }

    /** id. Resolves { data: a small JPEG, base64 }. */
    @PluginMethod
    public void thumb(PluginCall call) {
        try {
            ContentResolver cr = getContext().getContentResolver();
            Bitmap b;
            if (Build.VERSION.SDK_INT >= 29) {
                b = cr.loadThumbnail(uriOf(call), new Size(320, 320), null);
            } else {
                b = MediaStore.Images.Thumbnails.getThumbnail(cr, Long.parseLong(call.getString("id", "0")), MediaStore.Images.Thumbnails.MINI_KIND, null);
            }
            if (b == null) {
                call.reject("no thumbnail");
                return;
            }
            ByteArrayOutputStream s = new ByteArrayOutputStream();
            b.compress(Bitmap.CompressFormat.JPEG, 75, s);
            JSObject r = new JSObject();
            r.put("data", Base64.encodeToString(s.toByteArray(), Base64.NO_WRAP));
            call.resolve(r);
        } catch (Exception e) {
            call.reject(String.valueOf(e));
        }
    }

    /** id, offset, length (text). Resolves { data: that part of the picture file, base64, n: bytes in it }. */
    @PluginMethod
    public void read(PluginCall call) {
        try {
            long off = Long.parseLong(call.getString("offset", "0"));
            int len = Integer.parseInt(call.getString("length", "1048576"));
            InputStream in = getContext().getContentResolver().openInputStream(uriOf(call));
            if (in == null) {
                call.reject("cannot open");
                return;
            }
            try {
                long skipped = 0;
                while (skipped < off) {
                    long k = in.skip(off - skipped);
                    if (k <= 0) break;
                    skipped += k;
                }
                byte[] buf = new byte[len];
                int n = 0;
                while (skipped == off && n < len) {
                    int k = in.read(buf, n, len - n);
                    if (k < 0) break;
                    n += k;
                }
                JSObject r = new JSObject();
                r.put("data", Base64.encodeToString(buf, 0, n, Base64.NO_WRAP));
                r.put("n", String.valueOf(n));
                call.resolve(r);
            } finally {
                in.close();
            }
        } catch (Exception e) {
            call.reject(String.valueOf(e));
        }
    }
}
