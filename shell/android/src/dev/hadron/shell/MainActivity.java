package dev.hadron.shell;

import android.app.Activity;
import android.app.DownloadManager;
import android.content.ClipData;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.graphics.Insets;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.SystemClock;
import android.text.InputType;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.webkit.ConsoleMessage;
import android.webkit.CookieManager;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.SslErrorHandler;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

/**
 * Hadron on Android: one WebView on the server's phone page (<server>/m).
 * Nothing here knows about agents; every feature is the web page.
 *
 * The first run (and any page load that fails) shows the server screen. Only
 * scheme://host[:port]/path of the typed address is loaded and stored, never a
 * query or fragment; the page's own #fragment is remembered on pause and
 * reopened. Nothing is logged: no URL, no token.
 */
public class MainActivity extends Activity {
    private static final int BG = 0xFF0D1117;
    private static final int FG = 0xFFE6EDF3;
    private static final int FG2 = 0xFF8B949E;
    private static final int RED = 0xFFF85149;
    private static final int PICK_FILE = 1;
    private static final String PREFS = "hadron";
    private static final String KEY_URL = "serverUrl";
    private static final String KEY_FRAG = "pageFragment";  // encoded #fragment of the open /m page
    private static final long RETRY_MS = 3000;
    private static final long CRASH_LOOP_MS = 10000;

    private FrameLayout root;
    private WebView web;
    private View setup;
    private EditText urlField;
    private TextView errorText;
    private Uri server;                 // the stored page address (no query); null until set
    private boolean loading;            // a page load is under way and has not failed
    private boolean pageFinished;       // the /m page finished loading for the current load
    private boolean retryLeft;          // one automatic retry left for the current load
    private long lastCrashReload;       // elapsedRealtime of the last reload after a renderer crash
    private final Runnable retry = () -> load(false);
    private ValueCallback<Uri[]> fileCallback;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        root = new FrameLayout(this);
        root.setBackgroundColor(BG);
        web = new WebView(this);
        web.setBackgroundColor(BG);
        configureWebView();
        root.addView(web, match());
        setup = buildSetup();
        root.addView(setup, match());
        setContentView(root);
        applyInsets();

        String saved = getSharedPreferences(PREFS, MODE_PRIVATE).getString(KEY_URL, null);
        server = saved == null ? null : Uri.parse(saved);
        if (server == null) showSetup(null);
        else load(true);
    }

    // ---- WebView -----------------------------------------------------------

    private void configureWebView() {
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setDisplayZoomControls(false);
        s.setTextZoom(100);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setGeolocationEnabled(false);
        s.setSupportMultipleWindows(false); // target=_blank loads here, routed by shouldOverrideUrlLoading
        s.setJavaScriptCanOpenWindowsAutomatically(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        CookieManager.getInstance().setAcceptCookie(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, false);

        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                Uri u = req.getUrl();
                if (!req.isForMainFrame()) {
                    if (sameOrigin(u)) return false;
                    openExternally(u);
                    return true;
                }
                if (isPage(u)) return false;
                if (pageFinished && isFileDownload(u)) { download(u.toString(), null, null, null); return true; }
                if (!pageFinished) {
                    // a redirect before /m ever showed: opening it elsewhere would leave a blank page
                    loadFailed("The server redirected to " + (sameOrigin(u) ? u.getPath() : u.getHost()), false);
                    return true;
                }
                openExternally(u); // another origin, or another path on the server
                return true;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                if (loading && !pageFinished && isPage(Uri.parse(url))) {
                    pageFinished = true;
                    view.clearHistory(); // drop about:blank entries left by a failed load
                }
                CookieManager.getInstance().flush();
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest req, WebResourceError err) {
                // only the page itself: a download link's aborted navigation is no failed page
                if (req.isForMainFrame() && isPage(req.getUrl())) loadFailed(String.valueOf(err.getDescription()), true);
            }

            @Override
            public void onReceivedHttpError(WebView view, WebResourceRequest req, WebResourceResponse res) {
                if (req.isForMainFrame() && isPage(req.getUrl())) {
                    int code = res.getStatusCode();
                    loadFailed("The server answered HTTP " + code
                        + (code == 403 ? " — is this host name allowed by the server (HADRON_ALLOWED_HOSTS)?" : ""),
                        code >= 500);
                }
            }

            @Override
            public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError err) {
                handler.cancel();
                if (sameOrigin(Uri.parse(err.getUrl()))) loadFailed("The server's certificate was refused.", false);
            }

            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                if (view != web) return true; // already replaced
                rememberFragment();
                replaceWebView();
                long now = SystemClock.elapsedRealtime();
                boolean again = lastCrashReload != 0 && now - lastCrashReload < CRASH_LOOP_MS;
                if (server == null || setup.getVisibility() == View.VISIBLE) showSetup(null);
                else if (again) showSetup("The page stopped again right after reopening. Connect to try once more.");
                else { lastCrashReload = now; load(true); }
                return true;
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onConsoleMessage(ConsoleMessage m) {
                return true; // keep the page's console out of logcat
            }

            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> cb, FileChooserParams params) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = cb;
                try {
                    Intent pick = params.createIntent();
                    if (params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE) pick.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                    startActivityForResult(pick, PICK_FILE);
                    return true;
                } catch (ActivityNotFoundException e) {
                    fileCallback = null;
                    return false;
                }
            }
        });

        // <a href="/api/file?path=…" download> on the page: Android's DownloadManager fetches it
        // with the page's cookies (the HttpOnly session cookie authorises the GET)
        web.setDownloadListener((url, userAgent, disposition, mime, length) -> download(url, userAgent, disposition, mime));
    }

    /** A file link on the server (the Files sheet's /api/file?path=…). */
    private boolean isFileDownload(Uri u) {
        return sameOrigin(u) && "/api/file".equals(u.getPath());
    }

    /** Hand a same-origin download to DownloadManager; anything else is ignored. Nothing is logged. */
    private void download(String url, String userAgent, String disposition, String mime) {
        Uri u = url == null ? null : Uri.parse(url);
        if (!sameOrigin(u)) return;
        String name = downloadName(u, url, disposition, mime);
        try {
            DownloadManager.Request r = new DownloadManager.Request(u);
            String cookie = CookieManager.getInstance().getCookie(url);
            if (cookie != null && !cookie.isEmpty()) r.addRequestHeader("Cookie", cookie);
            if (userAgent != null && !userAgent.isEmpty()) r.addRequestHeader("User-Agent", userAgent);
            if (mime != null && !mime.isEmpty() && !"application/octet-stream".equals(mime)) r.setMimeType(mime);
            r.setTitle(name);
            r.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
            // API 29+: the public Downloads folder needs no permission. API 26-28 would need
            // WRITE_EXTERNAL_STORAGE granted at run time: use the app's own Downloads folder there.
            if (Build.VERSION.SDK_INT >= 29) r.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name);
            else r.setDestinationInExternalFilesDir(this, Environment.DIRECTORY_DOWNLOADS, name);
            DownloadManager dm = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
            if (dm == null) throw new IllegalStateException();
            dm.enqueue(r);
            Toast.makeText(this, "Downloading " + name, Toast.LENGTH_SHORT).show();
        } catch (RuntimeException e) {
            Toast.makeText(this, "Could not download " + name, Toast.LENGTH_SHORT).show();
        }
    }

    /** The file's name: the path parameter's basename, else what the response/URL suggests. */
    static String downloadName(Uri u, String url, String disposition, String mime) {
        String name = null;
        String path = null;
        try { path = u.getQueryParameter("path"); } catch (RuntimeException ignored) { }
        if (path != null) {
            String p = path.replace('\\', '/');
            while (p.endsWith("/")) p = p.substring(0, p.length() - 1);
            name = p.substring(p.lastIndexOf('/') + 1);
        }
        if (name == null || name.isEmpty()) name = URLUtil.guessFileName(url, disposition, mime);
        StringBuilder b = new StringBuilder();
        for (int i = 0; i < name.length(); i++) {
            char c = name.charAt(i);
            b.append(c < 0x20 || c == 0x7f || "/\\:*?\"<>|".indexOf(c) >= 0 ? '_' : c);
        }
        String safe = b.toString().trim();
        while (safe.startsWith(".")) safe = safe.substring(1);
        if (safe.isEmpty()) safe = "download";
        if (safe.length() > 120) {
            int dot = safe.lastIndexOf('.');
            String ext = dot > 0 && safe.length() - dot <= 12 ? safe.substring(dot) : "";
            safe = safe.substring(0, 120 - ext.length()) + ext;
        }
        return safe;
    }

    private boolean sameOrigin(Uri u) {
        if (server == null || u == null) return false;
        return eq(u.getScheme(), server.getScheme())
            && eq(u.getHost(), server.getHost())
            && port(u) == port(server);
    }

    /** The stored page itself: same origin and exactly its path. */
    private boolean isPage(Uri u) {
        return sameOrigin(u) && server.getPath() != null && server.getPath().equals(u.getPath());
    }

    private static boolean eq(String a, String b) {
        return a != null && a.equalsIgnoreCase(b);
    }

    private static int port(Uri u) {
        int p = u.getPort();
        if (p != -1) return p;
        return "https".equalsIgnoreCase(u.getScheme()) ? 443 : "http".equalsIgnoreCase(u.getScheme()) ? 80 : -1;
    }

    private void openExternally(Uri u) {
        String scheme = u.getScheme() == null ? "" : u.getScheme().toLowerCase();
        if (scheme.equals("javascript") || scheme.equals("file") || scheme.equals("content") || scheme.equals("intent")) return;
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, u).addCategory(Intent.CATEGORY_BROWSABLE));
        } catch (ActivityNotFoundException ignored) {
            // nothing on the phone opens it
        }
    }

    /** Load the stored page with the remembered #fragment; one automatic retry when asked. */
    private void load(boolean withRetry) {
        root.removeCallbacks(retry);
        hideSetup();
        loading = true;
        pageFinished = false;
        retryLeft = withRetry;
        String frag = getSharedPreferences(PREFS, MODE_PRIVATE).getString(KEY_FRAG, null);
        web.loadUrl(server.buildUpon().clearQuery().encodedFragment(frag).build().toString());
    }

    /** A main-frame failure: retry once after RETRY_MS when it may pass, else the server screen. */
    private void loadFailed(String why, boolean mayPass) {
        if (!loading) return; // this load already failed
        loading = false;
        web.stopLoading();
        web.loadUrl("about:blank");
        if (mayPass && retryLeft) {
            retryLeft = false;
            root.postDelayed(retry, RETRY_MS);
            return;
        }
        showSetup(why);
    }

    /** Keep the open page's #fragment (same-origin /m only) for the next start. */
    private void rememberFragment() {
        if (!pageFinished || setup.getVisibility() == View.VISIBLE) return; // keep what was stored
        String url = web.getUrl();
        Uri u = url == null ? null : Uri.parse(url);
        SharedPreferences.Editor e = getSharedPreferences(PREFS, MODE_PRIVATE).edit();
        if (u != null && isPage(u) && u.getEncodedFragment() != null) e.putString(KEY_FRAG, u.getEncodedFragment());
        else e.remove(KEY_FRAG);
        e.apply();
    }

    /** After a renderer crash: a fresh WebView in the old one's place, under the server screen. */
    private void replaceWebView() {
        int at = root.indexOfChild(web);
        root.removeView(web);
        web.destroy();
        web = new WebView(this);
        web.setBackgroundColor(BG);
        configureWebView();
        root.addView(web, at, match());
        loading = false;
        pageFinished = false;
    }

    @Override
    protected void onActivityResult(int request, int result, Intent data) {
        if (request == PICK_FILE) {
            if (fileCallback != null) fileCallback.onReceiveValue(pickedFiles(result, data));
            fileCallback = null;
            return;
        }
        super.onActivityResult(request, result, data);
    }

    /** Every file the picker returned: ClipData for a multiple pick, else the single result. */
    private static Uri[] pickedFiles(int result, Intent data) {
        if (result != RESULT_OK || data == null) return null;
        ClipData clip = data.getClipData();
        if (clip != null && clip.getItemCount() > 0) {
            java.util.ArrayList<Uri> uris = new java.util.ArrayList<>();
            for (int i = 0; i < clip.getItemCount(); i++) {
                Uri uri = clip.getItemAt(i).getUri();
                if (uri != null) uris.add(uri);
            }
            if (!uris.isEmpty()) return uris.toArray(new Uri[0]);
        }
        Uri[] one = WebChromeClient.FileChooserParams.parseResult(result, data);
        if (one != null) return one;
        return data.getData() != null ? new Uri[] { data.getData() } : null;
    }

    // ---- Server screen -----------------------------------------------------

    private View buildSetup() {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER_VERTICAL);
        box.setBackgroundColor(BG);
        int pad = dp(24);
        box.setPadding(pad, pad, pad, pad);

        TextView title = text("Hadron server", 22, FG);
        box.addView(title);

        TextView help = text("The address of the Hadron server, reachable from this phone "
            + "(for example over your tailnet).", 14, FG2);
        help.setPadding(0, dp(8), 0, dp(16));
        box.addView(help);

        urlField = new EditText(this);
        urlField.setHint("https://host.example");
        urlField.setHintTextColor(0xFF6E7681);
        urlField.setTextColor(FG);
        urlField.setSingleLine(true);
        urlField.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        urlField.setImeOptions(EditorInfo.IME_ACTION_GO | EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING);
        urlField.setOnEditorActionListener((v, action, ev) -> {
            boolean enter = ev != null && ev.getKeyCode() == KeyEvent.KEYCODE_ENTER && ev.getAction() == KeyEvent.ACTION_DOWN;
            if (action == EditorInfo.IME_ACTION_GO || enter) { connect(); return true; }
            return false;
        });
        box.addView(urlField);

        errorText = text("", 14, RED);
        errorText.setPadding(0, dp(8), 0, dp(8));
        box.addView(errorText);

        Button go = new Button(this);
        go.setText("Connect");
        go.setOnClickListener(v -> connect());
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.gravity = Gravity.END;
        box.addView(go, lp);
        return box;
    }

    private void showSetup(String error) {
        root.removeCallbacks(retry);
        loading = false;
        if (urlField.getText().length() == 0)                     // stored address, else the flavor's default
            urlField.setText(server != null ? server.toString() : getString(R.string.default_server));
        errorText.setText(error == null ? "" : error);
        errorText.setVisibility(error == null ? View.GONE : View.VISIBLE);
        setup.setVisibility(View.VISIBLE);
        web.setVisibility(View.INVISIBLE);
    }

    private void hideSetup() {
        setup.setVisibility(View.GONE);
        web.setVisibility(View.VISIBLE);
        InputMethodManager imm = (InputMethodManager) getSystemService(Context.INPUT_METHOD_SERVICE);
        if (imm != null) imm.hideSoftInputFromWindow(urlField.getWindowToken(), 0);
        web.requestFocus();
    }

    private void connect() {
        String typed = urlField.getText().toString().trim();
        if (typed.isEmpty()) { showSetup("Enter the server's address."); return; }
        if (!typed.contains("://")) typed = "https://" + typed;
        Uri u = Uri.parse(typed);
        if (!"https".equalsIgnoreCase(u.getScheme())) { showSetup("Only https:// addresses are allowed."); return; }
        if (u.getHost() == null || u.getHost().isEmpty()) { showSetup("That is not a web address."); return; }
        String path = u.getPath();
        if (path == null || path.isEmpty() || path.equals("/")) path = "/m";
        Uri keep = u.buildUpon().path(path).clearQuery().fragment(null).build(); // never a query or fragment
        SharedPreferences.Editor e = getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString(KEY_URL, keep.toString());
        if (!keep.equals(server)) e.remove(KEY_FRAG); // another server: the remembered page does not apply
        e.apply();
        server = keep;
        urlField.setText(keep.toString());
        load(false);
    }

    // ---- Window insets -----------------------------------------------------

    /**
     * API 30+: draw edge to edge (Android 15 forces it at targetSdk 35) and pad
     * the content by the system bars, the cutout and the keyboard — the WebView
     * shrinks when the keyboard opens, so the page's visualViewport sees it.
     * API 26-29: the window is laid out inside the bars and adjustResize does it.
     */
    private void applyInsets() {
        if (Build.VERSION.SDK_INT < 30) return;
        getWindow().setDecorFitsSystemWindows(false);
        getWindow().setStatusBarColor(Color.TRANSPARENT);
        getWindow().setNavigationBarColor(Color.TRANSPARENT);
        root.setOnApplyWindowInsetsListener((v, insets) -> {
            Insets bars = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
            Insets ime = insets.getInsets(WindowInsets.Type.ime());
            v.setPadding(bars.left, bars.top, bars.right, Math.max(bars.bottom, ime.bottom));
            return WindowInsets.CONSUMED;
        });
    }

    // ---- Lifecycle ---------------------------------------------------------

    @Override
    public void onBackPressed() {
        if (setup.getVisibility() != View.VISIBLE && web.canGoBack()) web.goBack();
        else super.onBackPressed();
    }

    @Override
    protected void onPause() {
        super.onPause();
        rememberFragment();
        web.onPause();
        CookieManager.getInstance().flush();
    }

    @Override
    protected void onResume() {
        super.onResume();
        web.onResume();
    }

    @Override
    protected void onDestroy() {
        if (fileCallback != null) { fileCallback.onReceiveValue(null); fileCallback = null; }
        root.removeCallbacks(retry);
        root.removeView(web);
        web.destroy();
        super.onDestroy();
    }

    // ---- helpers -----------------------------------------------------------

    private TextView text(String s, int sp, int color) {
        TextView t = new TextView(this);
        t.setText(s);
        t.setTextSize(TypedValue.COMPLEX_UNIT_SP, sp);
        t.setTextColor(color);
        return t;
    }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }

    private static FrameLayout.LayoutParams match() {
        return new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT);
    }
}
