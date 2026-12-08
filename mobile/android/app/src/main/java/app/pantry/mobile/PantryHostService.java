package app.pantry.mobile;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Intent;
import android.os.Build;
import android.os.IBinder;

import androidx.core.app.NotificationCompat;

public class PantryHostService extends Service {
    private static final String CHANNEL_ID = "pantry_host";
    private static PantryHostServer serverInstance;

    public static synchronized boolean ensureStarted(android.content.Context ctx) {
        if (serverInstance != null && serverInstance.isAlive()) return true;
        try {
            serverInstance = new PantryHostServer(ctx);
            serverInstance.start(5000, false);
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        ensureStarted(this);
        createChannel();
        String url = "http://" + PantryHostServer.detectWifiIp() + ":" + PantryHostServer.PORT;
        Notification notif = new NotificationCompat.Builder(this, CHANNEL_ID)
                .setContentTitle("Pantry Server Running")
                .setContentText("Connect on Wi-Fi: " + url)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setOngoing(true)
                .build();
        startForeground(101, notif);
        return START_STICKY;
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel ch = new NotificationChannel(
                    CHANNEL_ID,
                    "Pantry Host Server",
                    NotificationManager.IMPORTANCE_LOW
            );
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null) nm.createNotificationChannel(ch);
        }
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onDestroy() {
        super.onDestroy();
        if (serverInstance != null) {
            serverInstance.stop();
            serverInstance = null;
        }
    }
}
