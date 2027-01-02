package com.whalechat.whalechat.net

import android.content.Context
import android.content.pm.PackageManager
import android.os.Build

/**
 * Android 17 (API 37) blocks access to local-network addresses for apps targeting API 37
 * unless the app declares and receives ACCESS_LOCAL_NETWORK. The browser is unaffected,
 * so a missing permission looks like a TCP timeout of the app's WSS connection.
 */
object LocalNetworkPermission {
    const val PERMISSION = "android.permission.ACCESS_LOCAL_NETWORK"
    const val MIN_SDK = 37

    fun isRequired(): Boolean = Build.VERSION.SDK_INT >= MIN_SDK

    fun isGranted(context: Context): Boolean =
        !isRequired() || context.checkSelfPermission(PERMISSION) == PackageManager.PERMISSION_GRANTED
}
