package app.pantry.mobile;

import android.Manifest;
import android.annotation.SuppressLint;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Point;
import android.graphics.Rect;
import android.net.Uri;
import android.os.Bundle;
import android.provider.MediaStore;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import androidx.activity.OnBackPressedCallback;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.content.ContextCompat;
import androidx.core.content.FileProvider;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import androidx.webkit.WebViewAssetLoader;

import com.google.mlkit.vision.common.InputImage;
import com.google.mlkit.vision.text.Text;
import com.google.mlkit.vision.text.TextRecognition;
import com.google.mlkit.vision.text.TextRecognizer;
import com.google.mlkit.vision.text.latin.TextRecognizerOptions;

import org.json.JSONArray;

import java.io.File;
import java.io.IOException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;

public class MainActivity extends AppCompatActivity {
    private WebView webView;
    private PermissionRequest pendingWebPermission;
    private boolean pendingCameraForReceipt = false;
    private ValueCallback<Uri[]> fileUploadCallback;
    private Uri pendingCameraUri;

    private final ActivityResultLauncher<String> cameraPermLauncher =
            registerForActivityResult(new ActivityResultContracts.RequestPermission(), granted -> {
                if (pendingCameraForReceipt) {
                    pendingCameraForReceipt = false;
                    if (granted) {
                        launchReceiptCamera();
                    } else {
                        webView.evaluateJavascript("window.__onNativeReceiptError && window.__onNativeReceiptError('Camera permission denied')", null);
                    }
                    return;
                }
                if (pendingWebPermission != null) {
                    if (granted) {
                        pendingWebPermission.grant(pendingWebPermission.getResources());
                    } else {
                        pendingWebPermission.deny();
                    }
                    pendingWebPermission = null;
                }
            });

    private final ActivityResultLauncher<Intent> fileChooserLauncher =
            registerForActivityResult(new ActivityResultContracts.StartActivityForResult(), result -> {
                if (fileUploadCallback == null) return;
                Uri[] results = null;
                if (result.getResultCode() == RESULT_OK) {
                    Intent data = result.getData();
                    if (data != null && data.getData() != null) {
                        results = new Uri[]{data.getData()};
                    } else if (pendingCameraUri != null) {
                        results = new Uri[]{pendingCameraUri};
                    }
                }
                fileUploadCallback.onReceiveValue(results);
                fileUploadCallback = null;
                pendingCameraUri = null;
            });

    private final ActivityResultLauncher<Intent> barcodeLauncher =
            registerForActivityResult(new ActivityResultContracts.StartActivityForResult(), result -> {
                if (result.getResultCode() == RESULT_OK && result.getData() != null) {
                    String code = result.getData().getStringExtra(BarcodeScannerActivity.EXTRA_BARCODE);
                    if (code != null && !code.isEmpty()) {
                        String safe = code.replace("\\", "\\\\").replace("'", "\\'");
                        webView.evaluateJavascript("window.__onNativeBarcode && window.__onNativeBarcode('" + safe + "')", null);
                    }
                }
            });

    private final ActivityResultLauncher<Uri> takeReceiptPhotoLauncher =
            registerForActivityResult(new ActivityResultContracts.TakePicture(), success -> {
                Uri uri = pendingCameraUri;
                pendingCameraUri = null;
                if (Boolean.TRUE.equals(success) && uri != null) {
                    runOnDeviceReceiptOcr(uri);
                } else {
                    webView.evaluateJavascript("window.__onNativeReceiptError && window.__onNativeReceiptError('')", null);
                }
            });

    private final ActivityResultLauncher<String> pickReceiptPhotoLauncher =
            registerForActivityResult(new ActivityResultContracts.GetContent(), uri -> {
                if (uri != null) {
                    runOnDeviceReceiptOcr(uri);
                } else {
                    webView.evaluateJavascript("window.__onNativeReceiptError && window.__onNativeReceiptError('')", null);
                }
            });

    private void launchReceiptCamera() {
        try {
            File photo = File.createTempFile("receipt_", ".jpg", getCacheDir());
            pendingCameraUri = FileProvider.getUriForFile(
                    MainActivity.this,
                    getPackageName() + ".fileprovider",
                    photo
            );
            takeReceiptPhotoLauncher.launch(pendingCameraUri);
        } catch (IOException e) {
            webView.evaluateJavascript("window.__onNativeReceiptError && window.__onNativeReceiptError('Could not start camera')", null);
        }
    }

    private static class OcrBox {
        final String text;
        final double u, v, h;
        OcrBox(String text, double u, double v, double h) {
            this.text = text;
            this.u = u;
            this.v = v;
            this.h = Math.max(1.0, h);
        }
    }

    private void runOnDeviceReceiptOcr(Uri uri) {
        try {
            InputImage image = InputImage.fromFilePath(this, uri);
            TextRecognizer recognizer = TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS);
            recognizer.process(image)
                    .addOnSuccessListener(visionText -> {
                        List<Text.Line> rawLines = new ArrayList<>();
                        double sumCos = 0.0, sumSin = 0.0;
                        for (Text.TextBlock block : visionText.getTextBlocks()) {
                            for (Text.Line line : block.getLines()) {
                                if (line.getText() == null || line.getText().trim().isEmpty()) continue;
                                Point[] pts = line.getCornerPoints();
                                if (pts != null && pts.length == 4) {
                                    double dx = pts[1].x - pts[0].x;
                                    double dy = pts[1].y - pts[0].y;
                                    double len = Math.hypot(dx, dy);
                                    if (len > 10.0) {
                                        sumCos += dx / len;
                                        sumSin += dy / len;
                                    }
                                }
                                rawLines.add(line);
                            }
                        }
                        // Dominant reading-direction angle (handles 0, 90, 180, 270, and tilted receipts)
                        double angle = (sumCos == 0.0 && sumSin == 0.0) ? 0.0 : Math.atan2(sumSin, sumCos);
                        double cosA = Math.cos(-angle);
                        double sinA = Math.sin(-angle);

                        List<OcrBox> boxes = new ArrayList<>();
                        for (Text.Line line : rawLines) {
                            Point[] pts = line.getCornerPoints();
                            if (pts != null && pts.length == 4) {
                                double cx = (pts[0].x + pts[1].x + pts[2].x + pts[3].x) / 4.0;
                                double cy = (pts[0].y + pts[1].y + pts[2].y + pts[3].y) / 4.0;
                                double u = pts[0].x * cosA - pts[0].y * sinA;
                                double v = cx * sinA + cy * cosA;
                                double h = Math.hypot(pts[3].x - pts[0].x, pts[3].y - pts[0].y);
                                boxes.add(new OcrBox(line.getText().trim(), u, v, h));
                            } else if (line.getBoundingBox() != null) {
                                Rect r = line.getBoundingBox();
                                boxes.add(new OcrBox(line.getText().trim(), r.left, (r.top + r.bottom) / 2.0, r.height()));
                            }
                        }

                        // Sort top-to-bottom in canonical receipt space, group fragments on the same row
                        Collections.sort(boxes, Comparator.comparingDouble(b -> b.v));
                        List<List<OcrBox>> rows = new ArrayList<>();
                        for (OcrBox b : boxes) {
                            boolean placed = false;
                            for (List<OcrBox> row : rows) {
                                OcrBox ref = row.get(0);
                                double tol = Math.max(12.0, Math.max(ref.h, b.h) * 0.65);
                                if (Math.abs(b.v - ref.v) <= tol) {
                                    row.add(b);
                                    placed = true;
                                    break;
                                }
                            }
                            if (!placed) {
                                List<OcrBox> nr = new ArrayList<>();
                                nr.add(b);
                                rows.add(nr);
                            }
                        }
                        JSONArray out = new JSONArray();
                        for (List<OcrBox> row : rows) {
                            Collections.sort(row, Comparator.comparingDouble(o -> o.u));
                            StringBuilder sb = new StringBuilder();
                            for (int i = 0; i < row.size(); i++) {
                                if (i > 0) sb.append("  ");
                                sb.append(row.get(i).text);
                            }
                            out.put(sb.toString());
                        }
                        String json = out.toString();
                        String escaped = json.replace("\\", "\\\\").replace("'", "\\'").replace("\n", "\\n");
                        webView.evaluateJavascript("window.__onNativeReceiptLines && window.__onNativeReceiptLines('" + escaped + "')", null);
                        recognizer.close();
                    })
                    .addOnFailureListener(e -> {
                        String msg = (e.getMessage() != null ? e.getMessage() : "OCR failed").replace("'", "\\'");
                        webView.evaluateJavascript("window.__onNativeReceiptError && window.__onNativeReceiptError('" + msg + "')", null);
                        recognizer.close();
                    });
        } catch (IOException e) {
            String msg = (e.getMessage() != null ? e.getMessage() : "Could not open image").replace("'", "\\'");
            webView.evaluateJavascript("window.__onNativeReceiptError && window.__onNativeReceiptError('" + msg + "')", null);
        }
    }

    private class NativeBridge {
        @JavascriptInterface
        public String startHostServer() {
            boolean ok = PantryHostService.ensureStarted(MainActivity.this);
            runOnUiThread(() -> {
                Intent svc = new Intent(MainActivity.this, PantryHostService.class);
                ContextCompat.startForegroundService(MainActivity.this, svc);
            });
            String ip = PantryHostServer.detectWifiIp();
            try {
                return new org.json.JSONObject()
                        .put("ok", ok)
                        .put("local_url", "http://127.0.0.1:" + PantryHostServer.PORT)
                        .put("lan_url", "http://" + ip + ":" + PantryHostServer.PORT)
                        .put("port", PantryHostServer.PORT)
                        .toString();
            } catch (Exception e) {
                return "{\"ok\":false}";
            }
        }

        @JavascriptInterface
        public void scanBarcode() {
            runOnUiThread(() -> {
                Intent i = new Intent(MainActivity.this, BarcodeScannerActivity.class);
                barcodeLauncher.launch(i);
            });
        }

        @JavascriptInterface
        public void snapReceipt() {
            runOnUiThread(() -> {
                if (ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.CAMERA)
                        == PackageManager.PERMISSION_GRANTED) {
                    launchReceiptCamera();
                } else {
                    pendingCameraForReceipt = true;
                    cameraPermLauncher.launch(Manifest.permission.CAMERA);
                }
            });
        }

        @JavascriptInterface
        public void pickReceipt() {
            runOnUiThread(() -> pickReceiptPhotoLauncher.launch("image/*"));
        }

        @JavascriptInterface
        public void scanReceipt() {
            snapReceipt();
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        WindowInsetsControllerCompat insetsCtrl =
                WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        if (insetsCtrl != null) {
            insetsCtrl.setAppearanceLightStatusBars(false);
            insetsCtrl.setAppearanceLightNavigationBars(false);
        }

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(0xFF0D1117);

        webView = new WebView(this);
        webView.setBackgroundColor(0xFF0D1117);
        webView.setLongClickable(false);
        webView.setHapticFeedbackEnabled(false);
        webView.setOnLongClickListener(v -> true);
        root.addView(webView, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
        ));
        setContentView(root);

        ViewCompat.setOnApplyWindowInsetsListener(root, (v, windowInsets) -> {
            Insets bars = windowInsets.getInsets(
                    WindowInsetsCompat.Type.systemBars()
                            | WindowInsetsCompat.Type.displayCutout()
                            | WindowInsetsCompat.Type.ime()
            );
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom);
            return WindowInsetsCompat.CONSUMED;
        });

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setAllowFileAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        webView.addJavascriptInterface(new NativeBridge(), "PantryNative");

        WebViewAssetLoader assetLoader = new WebViewAssetLoader.Builder()
                .addPathHandler("/", new WebViewAssetLoader.AssetsPathHandler(this))
                .build();

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if ("appassets.androidplatform.net".equals(uri.getHost())) {
                    String path = uri.getPath();
                    if (path == null || path.equals("/")) {
                        uri = Uri.parse("https://appassets.androidplatform.net/www/index.html");
                    } else if (!path.startsWith("/www/")) {
                        uri = Uri.parse("https://appassets.androidplatform.net/www" + path);
                    }
                    return assetLoader.shouldInterceptRequest(uri);
                }
                return super.shouldInterceptRequest(view, request);
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(PermissionRequest request) {
                runOnUiThread(() -> {
                    if (ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.CAMERA)
                            == PackageManager.PERMISSION_GRANTED) {
                        request.grant(request.getResources());
                    } else {
                        pendingWebPermission = request;
                        cameraPermLauncher.launch(Manifest.permission.CAMERA);
                    }
                });
            }

            @Override
            public boolean onShowFileChooser(
                    WebView view,
                    ValueCallback<Uri[]> callback,
                    FileChooserParams params
            ) {
                if (fileUploadCallback != null) {
                    fileUploadCallback.onReceiveValue(null);
                }
                fileUploadCallback = callback;

                Intent contentIntent = new Intent(Intent.ACTION_GET_CONTENT);
                contentIntent.addCategory(Intent.CATEGORY_OPENABLE);
                contentIntent.setType("image/*");

                Intent cameraIntent = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
                try {
                    File photo = File.createTempFile("receipt_", ".jpg", getCacheDir());
                    pendingCameraUri = FileProvider.getUriForFile(
                            MainActivity.this,
                            getPackageName() + ".fileprovider",
                            photo
                    );
                    cameraIntent.putExtra(MediaStore.EXTRA_OUTPUT, pendingCameraUri);
                } catch (IOException ignored) {
                    cameraIntent = null;
                }

                Intent chooser = Intent.createChooser(contentIntent, "Select or snap receipt");
                if (cameraIntent != null) {
                    chooser.putExtra(Intent.EXTRA_INITIAL_INTENTS, new Intent[]{cameraIntent});
                }
                fileChooserLauncher.launch(chooser);
                return true;
            }
        });

        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (webView.canGoBack()) {
                    webView.goBack();
                } else {
                    finish();
                }
            }
        });

        webView.loadUrl("https://appassets.androidplatform.net/");
    }
}
