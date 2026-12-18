package dev.interstitiumlabs.obd11;

import android.graphics.Color;
import android.os.Bundle;
import android.view.ViewGroup;
import android.webkit.WebView;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(ElmBridgePlugin.class);
        super.onCreate(savedInstanceState);

        // Keep the WebView clear of the system bars (same shell behaviour as
        // the fleet's IL app: reserve the bars' own heights as margins and
        // pin the bar colours to the brand navy).
        getWindow().setStatusBarColor(Color.parseColor("#05080F"));
        getWindow().setNavigationBarColor(Color.parseColor("#05080F"));
        applySystemBarMargins();
    }

    private int systemDimenPx(String name) {
        int id = getResources().getIdentifier(name, "dimen", "android");
        return (id > 0) ? getResources().getDimensionPixelSize(id) : 0;
    }

    private void applySystemBarMargins() {
        if (getBridge() == null || getBridge().getWebView() == null) {
            return;
        }
        WebView webView = getBridge().getWebView();
        if (webView.getLayoutParams() instanceof ViewGroup.MarginLayoutParams) {
            ViewGroup.MarginLayoutParams lp =
                    (ViewGroup.MarginLayoutParams) webView.getLayoutParams();
            lp.topMargin = systemDimenPx("status_bar_height");
            lp.bottomMargin = systemDimenPx("navigation_bar_height");
            webView.setLayoutParams(lp);
        }
    }
}
