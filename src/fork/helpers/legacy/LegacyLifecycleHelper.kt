package desu.inugram.helpers.legacy

import android.app.Activity
import android.app.Application
import android.content.Context
import android.os.Bundle
import desu.inugram.helpers.dialogs.DrawerHelper

object LegacyLifecycleHelper {
    @Volatile
    private var registered = false

    fun init(context: Context) {
        if (registered) return
        val app = context.applicationContext as? Application ?: return
        registered = true
        app.registerActivityLifecycleCallbacks(object : Application.ActivityLifecycleCallbacks {
            override fun onActivityDestroyed(activity: Activity) {
                DrawerHelper.onHostDestroyed(activity)
            }

            override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) = Unit
            override fun onActivityStarted(activity: Activity) = Unit
            override fun onActivityResumed(activity: Activity) = Unit
            override fun onActivityPaused(activity: Activity) = Unit
            override fun onActivityStopped(activity: Activity) = Unit
            override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) = Unit
        })
    }
}
