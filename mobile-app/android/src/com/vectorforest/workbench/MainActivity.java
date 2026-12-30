package com.vectorforest.workbench;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.DialogInterface;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.DownloadListener;
import android.webkit.JavascriptInterface;
import android.webkit.JsResult;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;

public class MainActivity extends Activity {
    private static final String WORKBENCH_URL = "https://work.huangbai.online/";
    private static final String WORKBENCH_HOST = "work.huangbai.online";
    private static final String LEGACY_HOST = "118.196.95.140";
    private static final int FILE_CHOOSER_REQ = 1001;
    private static final int SAVE_DOWNLOAD_REQ = 1002;

    private FrameLayout rootLayout;
    private WebView webView;
    private LinearLayout splashView;
    private LinearLayout errorView;
    private TextView errorDetailText;
    private View customFullscreenView;
    private WebChromeClient.CustomViewCallback customViewCallback;
    private WebChromeClient chromeClient;
    private ValueCallback<Uri[]> filePathCallback;
    private String pendingDownloadUrl;
    private boolean hasLoadedOnce = false;

    public static class NativeAppBridge {
        @JavascriptInterface
        public String getPlatform() {
            return "android";
        }

        @JavascriptInterface
        public String getVersion() {
            return "0.4.0";
        }
    }

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        configureSystemBars();

        rootLayout = new FrameLayout(this);
        rootLayout.setBackgroundColor(Color.parseColor("#F4F5F7"));

        webView = new WebView(this);
        webView.setBackgroundColor(Color.parseColor("#F4F5F7"));
        configureWebView();

        splashView = buildSplashView();
        errorView = buildErrorView();
        errorView.setVisibility(View.GONE);

        rootLayout.addView(webView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT));
        rootLayout.addView(errorView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT));
        rootLayout.addView(splashView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT));

        setContentView(rootLayout);
        webView.loadUrl(WORKBENCH_URL);
    }

    private void configureSystemBars() {
        Window window = getWindow();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            window.clearFlags(WindowManager.LayoutParams.FLAG_TRANSLUCENT_STATUS);
            window.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS);
            window.setStatusBarColor(Color.parseColor("#FFFFFF"));
            window.setNavigationBarColor(Color.parseColor("#FFFFFF"));
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            int flags = window.getDecorView().getSystemUiVisibility();
            flags |= View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
            if (Build.VERSION.SDK_INT >= 26) {
                flags |= 0x00000010; // SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR
            }
            window.getDecorView().setSystemUiVisibility(flags);
        }
    }

    private int dp(int value) {
        return Math.round(TypedValue.applyDimension(
                TypedValue.COMPLEX_UNIT_DIP, value, getResources().getDisplayMetrics()));
    }

    private LinearLayout buildSplashView() {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER);
        box.setBackgroundColor(Color.parseColor("#F4F5F7"));

        ImageView icon = new ImageView(this);
        icon.setImageResource(R.mipmap.ic_launcher);
        GradientDrawable clipBg = new GradientDrawable();
        clipBg.setColor(Color.parseColor("#171717"));
        clipBg.setCornerRadius(dp(18));
        icon.setBackground(clipBg);
        icon.setPadding(dp(8), dp(8), dp(8), dp(8));
        LinearLayout.LayoutParams iconLp = new LinearLayout.LayoutParams(dp(72), dp(72));
        box.addView(icon, iconLp);

        TextView title = new TextView(this);
        title.setText("向量森林");
        title.setTextColor(Color.parseColor("#171717"));
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 20);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        LinearLayout.LayoutParams titleLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        titleLp.topMargin = dp(14);
        box.addView(title, titleLp);

        TextView sub = new TextView(this);
        sub.setText("团队项目工作台");
        sub.setTextColor(Color.parseColor("#737373"));
        sub.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        LinearLayout.LayoutParams subLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        subLp.topMargin = dp(4);
        box.addView(sub, subLp);

        ProgressBar spinner = new ProgressBar(this);
        LinearLayout.LayoutParams spinLp = new LinearLayout.LayoutParams(dp(26), dp(26));
        spinLp.topMargin = dp(24);
        box.addView(spinner, spinLp);
        return box;
    }

    private LinearLayout buildErrorView() {
        LinearLayout outer = new LinearLayout(this);
        outer.setOrientation(LinearLayout.VERTICAL);
        outer.setGravity(Gravity.CENTER);
        outer.setBackgroundColor(Color.parseColor("#F4F5F7"));
        outer.setPadding(dp(28), dp(28), dp(28), dp(28));

        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setGravity(Gravity.CENTER_HORIZONTAL);
        card.setPadding(dp(24), dp(26), dp(24), dp(24));
        GradientDrawable cardBg = new GradientDrawable();
        cardBg.setColor(Color.WHITE);
        cardBg.setCornerRadius(dp(16));
        cardBg.setStroke(dp(1), Color.parseColor("#E5E7EB"));
        card.setBackground(cardBg);

        TextView heading = new TextView(this);
        heading.setText("暂时无法连接工作台");
        heading.setTextColor(Color.parseColor("#171717"));
        heading.setTextSize(TypedValue.COMPLEX_UNIT_SP, 17);
        heading.setTypeface(Typeface.DEFAULT_BOLD);
        card.addView(heading);

        errorDetailText = new TextView(this);
        errorDetailText.setText("请检查手机网络连接或代理设置后重试。");
        errorDetailText.setTextColor(Color.parseColor("#6B7280"));
        errorDetailText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        errorDetailText.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams detailLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        detailLp.topMargin = dp(8);
        card.addView(errorDetailText, detailLp);

        Button retry = new Button(this);
        retry.setText("重新连接");
        retry.setTextColor(Color.WHITE);
        retry.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        retry.setAllCaps(false);
        GradientDrawable btnBg = new GradientDrawable();
        btnBg.setColor(Color.parseColor("#171717"));
        btnBg.setCornerRadius(dp(10));
        retry.setBackground(btnBg);
        retry.setPadding(dp(22), dp(10), dp(22), dp(10));
        retry.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                errorView.setVisibility(View.GONE);
                splashView.setAlpha(1f);
                splashView.setVisibility(View.VISIBLE);
                webView.reload();
            }
        });
        LinearLayout.LayoutParams btnLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        btnLp.topMargin = dp(18);
        card.addView(retry, btnLp);

        outer.addView(card, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        return outer;
    }

    private boolean isWorkbenchHost(Uri uri) {
        if (uri == null || uri.getHost() == null) return false;
        String host = uri.getHost().toLowerCase();
        return WORKBENCH_HOST.equals(host) || LEGACY_HOST.equals(host);
    }

    private void openExternal(Uri uri) {
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, uri);
            startActivity(intent);
        } catch (ActivityNotFoundException ignored) {
        }
    }

    private boolean isWorkbenchDownload(String url) {
        if (url == null || !url.startsWith(WORKBENCH_URL + "api/workbench?")) return false;
        String page = webView.getUrl();
        if (page == null || !page.startsWith(WORKBENCH_URL)) return false;
        Uri uri = Uri.parse(url);
        return "1".equals(uri.getQueryParameter("download")) &&
                ("1".equals(uri.getQueryParameter("media")) || uri.getQueryParameter("opsFile") != null
                        || uri.getQueryParameter("commentFile") != null);
    }

    private void chooseDownloadDestination(String url, String disposition, String mime) {
        String name = URLUtil.guessFileName(url, disposition, mime);
        // 旧版 Android 只识别 ASCII filename，优先保留服务端的中文文件名。
        String marker = "filename*=UTF-8''";
        int index = disposition == null ? -1 : disposition.indexOf(marker);
        if (index >= 0) name = Uri.decode(disposition.substring(index + marker.length()).split(";", 2)[0]);
        Intent save = new Intent(Intent.ACTION_CREATE_DOCUMENT);
        save.addCategory(Intent.CATEGORY_OPENABLE);
        save.setType(mime == null ? "application/octet-stream" : mime);
        save.putExtra(Intent.EXTRA_TITLE, name.replace('/', '_').replace('\\', '_'));
        pendingDownloadUrl = url;
        try {
            startActivityForResult(save, SAVE_DOWNLOAD_REQ);
        } catch (ActivityNotFoundException e) {
            pendingDownloadUrl = null;
            Toast.makeText(this, "没有可用的文件保存工具", Toast.LENGTH_LONG).show();
        }
    }

    private void saveDownload(final String url, final Uri destination) {
        final String cookie = CookieManager.getInstance().getCookie(url);
        Toast.makeText(this, "正在下载，请保持工作台打开", Toast.LENGTH_SHORT).show();
        new Thread(new Runnable() {
            @Override
            public void run() {
                HttpURLConnection request = null;
                boolean saved;
                try {
                    request = (HttpURLConnection) new URL(url).openConnection();
                    // 不让工作台登录凭据跟随对象存储的 302 跳转。
                    request.setInstanceFollowRedirects(false);
                    if (cookie != null) request.setRequestProperty("Cookie", cookie);
                    if (request.getResponseCode() == HttpURLConnection.HTTP_MOVED_TEMP) {
                        String location = request.getHeaderField("Location");
                        if (location == null || !location.startsWith("https://")) throw new IOException();
                        request.disconnect();
                        request = (HttpURLConnection) new URL(location).openConnection();
                        request.setInstanceFollowRedirects(false);
                    } else {
                        String disposition = request.getHeaderField("Content-Disposition");
                        if (disposition == null || !disposition.startsWith("attachment")) throw new IOException();
                    }
                    if (request.getResponseCode() != HttpURLConnection.HTTP_OK) throw new IOException();
                    try (InputStream input = request.getInputStream();
                         OutputStream output = getContentResolver().openOutputStream(destination)) {
                        if (output == null) throw new IOException();
                        byte[] buffer = new byte[65536];
                        int n;
                        while ((n = input.read(buffer)) != -1) output.write(buffer, 0, n);
                    }
                    saved = true;
                } catch (IOException | SecurityException e) {
                    saved = false;
                } finally {
                    if (request != null) request.disconnect();
                }
                final String message = saved ? "文件已保存" : "下载失败，请检查登录状态和保存位置后重试";
                runOnUiThread(new Runnable() {
                    @Override public void run() {
                        Toast.makeText(getApplicationContext(), message, Toast.LENGTH_LONG).show();
                    }
                });
            }
        }).start();
    }

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    private void configureWebView() {
        CookieManager cookieManager = CookieManager.getInstance();
        cookieManager.setAcceptCookie(true);
        cookieManager.setAcceptThirdPartyCookies(webView, true);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(true);
        settings.setAllowContentAccess(true);
        settings.setLoadsImagesAutomatically(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setUseWideViewPort(true);
        settings.setLoadWithOverviewMode(true);
        settings.setSupportZoom(false);
        settings.setBuiltInZoomControls(false);
        settings.setDisplayZoomControls(false);
        settings.setTextZoom(100);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        settings.setUserAgentString(settings.getUserAgentString() + " VectorForestApp/0.4.0");

        webView.setOverScrollMode(View.OVER_SCROLL_NEVER);
        webView.addJavascriptInterface(new NativeAppBridge(), "WorkbenchMobileApp");

        webView.setDownloadListener(new DownloadListener() {
            @Override
            public void onDownloadStart(String url, String userAgent, String contentDisposition, String mimetype, long contentLength) {
                if (isWorkbenchDownload(url)) {
                    chooseDownloadDestination(url, contentDisposition, mimetype);
                } else if (url != null && (url.startsWith("http://") || url.startsWith("https://"))) {
                    openExternal(Uri.parse(url));
                }
            }
        });

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                if (url == null) return false;
                Uri uri = Uri.parse(url);
                String scheme = uri.getScheme() != null ? uri.getScheme().toLowerCase() : "";
                if (!"http".equals(scheme) && !"https".equals(scheme)) {
                    openExternal(uri);
                    return true;
                }
                if (!isWorkbenchHost(uri)) {
                    openExternal(uri);
                    return true;
                }
                // 同源附件交给 WebView 的 DownloadListener，普通凭证预览仍沿用原逻辑。
                if (isWorkbenchDownload(url)) return false;
                String path = uri.getPath() != null ? uri.getPath() : "";
                if (path.startsWith("/downloads/") || uri.getQueryParameter("opsFile") != null || uri.getQueryParameter("coverImage") != null) {
                    openExternal(uri);
                    return true;
                }
                return false;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                hasLoadedOnce = true;
                CookieManager.getInstance().flush();
                if (splashView.getVisibility() == View.VISIBLE) {
                    splashView.animate().alpha(0f).setDuration(180).withEndAction(new Runnable() {
                        @Override
                        public void run() {
                            splashView.setVisibility(View.GONE);
                        }
                    }).start();
                }
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                super.onReceivedError(view, request, error);
                if (request != null && request.isForMainFrame() && !hasLoadedOnce) {
                    splashView.setVisibility(View.GONE);
                    if (error != null && error.getDescription() != null) {
                        errorDetailText.setText("网络暂不可达（" + error.getDescription() + "），如果开启了全局代理请将 118.196.95.140 设为直连。");
                    }
                    errorView.setVisibility(View.VISIBLE);
                }
            }
        });

        chromeClient = new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (filePathCallback != null) {
                    filePathCallback.onReceiveValue(null);
                }
                filePathCallback = callback;
                Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                String[] accepts = params != null ? params.getAcceptTypes() : null;
                String primaryType = "*/*";
                if (accepts != null && accepts.length == 1 && accepts[0] != null && !accepts[0].isEmpty() && !accepts[0].contains(",")) {
                    String candidate = accepts[0].trim();
                    if (candidate.contains("/")) primaryType = candidate;
                } else if (accepts != null && accepts.length > 0) {
                    String joined = "";
                    for (String a : accepts) joined += (a != null ? a : "") + ",";
                    if (joined.contains("video/") && !joined.contains("image/") && !joined.contains("pdf")) {
                        primaryType = "video/*";
                    } else if (joined.contains("image/") && !joined.contains("pdf") && !joined.contains("video/")) {
                        primaryType = "image/*";
                    }
                }
                intent.setType(primaryType);
                try {
                    startActivityForResult(Intent.createChooser(intent, "选择文件"), FILE_CHOOSER_REQ);
                    return true;
                } catch (ActivityNotFoundException e) {
                    filePathCallback = null;
                    return false;
                }
            }

            @Override
            public boolean onJsConfirm(WebView view, String url, String message, final JsResult result) {
                new AlertDialog.Builder(MainActivity.this)
                        .setTitle("向量森林")
                        .setMessage(message)
                        .setPositiveButton("确定", new DialogInterface.OnClickListener() {
                            @Override
                            public void onClick(DialogInterface dialog, int which) {
                                result.confirm();
                            }
                        })
                        .setNegativeButton("取消", new DialogInterface.OnClickListener() {
                            @Override
                            public void onClick(DialogInterface dialog, int which) {
                                result.cancel();
                            }
                        })
                        .setOnCancelListener(new DialogInterface.OnCancelListener() {
                            @Override
                            public void onCancel(DialogInterface dialog) {
                                result.cancel();
                            }
                        })
                        .show();
                return true;
            }

            @Override
            public boolean onJsAlert(WebView view, String url, String message, final JsResult result) {
                new AlertDialog.Builder(MainActivity.this)
                        .setTitle("向量森林")
                        .setMessage(message)
                        .setPositiveButton("好", new DialogInterface.OnClickListener() {
                            @Override
                            public void onClick(DialogInterface dialog, int which) {
                                result.confirm();
                            }
                        })
                        .setOnCancelListener(new DialogInterface.OnCancelListener() {
                            @Override
                            public void onCancel(DialogInterface dialog) {
                                result.confirm();
                            }
                        })
                        .show();
                return true;
            }

            @Override
            public void onShowCustomView(View view, CustomViewCallback callback) {
                if (customFullscreenView != null) {
                    callback.onCustomViewHidden();
                    return;
                }
                customFullscreenView = view;
                customViewCallback = callback;
                customFullscreenView.setBackgroundColor(Color.BLACK);
                rootLayout.addView(customFullscreenView, new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT,
                        ViewGroup.LayoutParams.MATCH_PARENT));
                webView.setVisibility(View.GONE);
            }

            @Override
            public void onHideCustomView() {
                if (customFullscreenView == null) return;
                rootLayout.removeView(customFullscreenView);
                customFullscreenView = null;
                if (customViewCallback != null) {
                    customViewCallback.onCustomViewHidden();
                    customViewCallback = null;
                }
                webView.setVisibility(View.VISIBLE);
            }
        };
        webView.setWebChromeClient(chromeClient);
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == SAVE_DOWNLOAD_REQ) {
            String url = pendingDownloadUrl;
            pendingDownloadUrl = null;
            if (resultCode == Activity.RESULT_OK && data != null && data.getData() != null
                    && "content".equals(data.getData().getScheme()) && url != null) {
                saveDownload(url, data.getData());
            }
            return;
        }
        if (requestCode == FILE_CHOOSER_REQ) {
            if (filePathCallback != null) {
                Uri[] results = null;
                if (resultCode == Activity.RESULT_OK && data != null && data.getData() != null) {
                    results = new Uri[]{data.getData()};
                }
                filePathCallback.onReceiveValue(results);
                filePathCallback = null;
            }
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    @Override
    public void onBackPressed() {
        if (customFullscreenView != null && chromeClient != null) {
            chromeClient.onHideCustomView();
            return;
        }
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
            return;
        }
        super.onBackPressed();
    }

    @Override
    protected void onPause() {
        super.onPause();
        CookieManager.getInstance().flush();
    }

    @Override
    protected void onDestroy() {
        CookieManager.getInstance().flush();
        if (webView != null) {
            webView.destroy();
        }
        super.onDestroy();
    }
}
