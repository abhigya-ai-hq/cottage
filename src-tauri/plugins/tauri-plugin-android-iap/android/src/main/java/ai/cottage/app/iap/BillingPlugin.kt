package ai.cottage.app.iap

import android.app.Activity
import android.os.Handler
import android.os.Looper
import androidx.appcompat.app.AppCompatActivity
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import com.android.billingclient.api.BillingClient
import com.android.billingclient.api.BillingClientStateListener
import com.android.billingclient.api.BillingFlowParams
import com.android.billingclient.api.BillingResult
import com.android.billingclient.api.PendingPurchasesParams
import com.android.billingclient.api.ProductDetails
import com.android.billingclient.api.Purchase
import com.android.billingclient.api.PurchasesUpdatedListener
import com.android.billingclient.api.QueryProductDetailsParams
import com.android.billingclient.api.QueryPurchasesParams
import org.json.JSONArray
import java.lang.ref.WeakReference
import java.util.concurrent.atomic.AtomicBoolean

/** Jackson has no Kotlin module, so arguments are a no-arg class with mutable properties. */
@InvokeArg
class ProductIdArgs {
    var productId: String? = null
}

/**
 * Native half of the Android billing bridge: one application-scoped
 * `BillingClient` for subscriptions. Purchases are never acknowledged or
 * consumed here; the backend verifies and acknowledges them. Never log a
 * purchase token, order ID, or account identifier.
 */
@TauriPlugin
class BillingPlugin(activity: Activity) : Plugin(activity) {
    // The plugin instance outlives activity recreation, so keep only the
    // application context and a weak host reference refreshed on resume.
    private val appContext = activity.applicationContext
    private var activityRef = WeakReference<Activity>(activity)
    private val main = Handler(Looper.getMainLooper())
    private val purchaseInFlight = AtomicBoolean(false)

    // The remaining fields are read and written on the main thread only.
    private var billingClient: BillingClient? = null
    private var connected = false
    private var connecting = false
    private var connectionGeneration = 0
    private val connectWaiters = mutableListOf<(Boolean) -> Unit>()
    private var activePurchase: ActivePurchase? = null

    private val purchasesUpdatedListener = PurchasesUpdatedListener { billingResult, purchases ->
        handlePurchasesUpdated(billingResult, purchases)
    }

    override fun onResume(activity: AppCompatActivity) {
        activityRef = WeakReference(activity)
    }

    @Command
    fun purchase(invoke: Invoke) {
        val productId = try {
            invoke.parseArgs(ProductIdArgs::class.java).productId
        } catch (_: Throwable) {
            null
        }
        if (productId == null || !validProductId(productId)) {
            invoke.reject(ERROR_INVALID_REQUEST, ERROR_INVALID_REQUEST)
            return
        }
        if (!purchaseInFlight.compareAndSet(false, true)) {
            invoke.reject(ERROR_PURCHASE_IN_PROGRESS, ERROR_PURCHASE_IN_PROGRESS)
            return
        }
        main.post {
            val active = ActivePurchase(productId, invoke)
            activePurchase = active
            active.arm()
            try {
                ensureConnected { ok ->
                    if (ok) {
                        try {
                            queryProductDetails(productId, active)
                        } catch (_: Throwable) {
                            active.fail(ERROR_PURCHASE_FAILED)
                        }
                    } else {
                        active.fail(ERROR_UNAVAILABLE)
                    }
                }
            } catch (_: Throwable) {
                active.fail(ERROR_PURCHASE_FAILED)
            }
        }
    }

    @Command
    fun queryPurchases(invoke: Invoke) {
        val answered = AtomicBoolean(false)
        fun rejectOnce(code: String) {
            if (answered.compareAndSet(false, true)) {
                invoke.reject(code, code)
            }
        }
        fun resolveOnce(payload: JSObject) {
            if (answered.compareAndSet(false, true)) {
                invoke.resolve(payload)
            }
        }
        main.post {
            try {
                ensureConnected { ok ->
                    if (!ok) {
                        rejectOnce(ERROR_UNAVAILABLE)
                    } else {
                        val client = billingClient
                        if (client == null || !connected || !client.isReady) {
                            rejectOnce(ERROR_UNAVAILABLE)
                        } else {
                            querySubscriptions(client, ::resolveOnce, ::rejectOnce)
                        }
                    }
                }
            } catch (_: Throwable) {
                rejectOnce(ERROR_QUERY_FAILED)
            }
        }
    }

    /** Runs on the main thread. Exactly one waiter callback fires per call. */
    private fun ensureConnected(onReady: (Boolean) -> Unit) {
        val existing = billingClient
        if (existing != null && connected && existing.isReady) {
            onReady(true)
            return
        }
        connectWaiters.add(onReady)
        if (connecting) return

        val attempt = connectionGeneration + 1
        connectionGeneration = attempt
        connecting = true
        connected = false

        val client = existing ?: newClient().also { billingClient = it }
        try {
            client.startConnection(object : BillingClientStateListener {
                override fun onBillingSetupFinished(billingResult: BillingResult) {
                    main.post {
                        if (attempt != connectionGeneration) return@post
                        connecting = false
                        val ok = billingResult.responseCode == BillingClient.BillingResponseCode.OK
                        connected = ok
                        deliverConnectWaiters(ok)
                        if (!ok) resetClient()
                    }
                }

                override fun onBillingServiceDisconnected() {
                    main.post {
                        if (attempt != connectionGeneration) return@post
                        connecting = false
                        connected = false
                        deliverConnectWaiters(false)
                        activePurchase?.fail(ERROR_UNAVAILABLE)
                        resetClient()
                    }
                }
            })
        } catch (_: Throwable) {
            connecting = false
            connected = false
            deliverConnectWaiters(false)
            resetClient()
        }
    }

    private fun deliverConnectWaiters(ok: Boolean) {
        val waiters = connectWaiters.toList()
        connectWaiters.clear()
        for (waiter in waiters) {
            try {
                waiter(ok)
            } catch (_: Throwable) {
                // Each caller settles its own request inside the callback.
            }
        }
    }

    private fun newClient(): BillingClient =
        BillingClient.newBuilder(appContext)
            .setListener(purchasesUpdatedListener)
            .enablePendingPurchases(
                PendingPurchasesParams.newBuilder()
                    .enableOneTimeProducts()
                    .build()
            )
            .build()

    /** Drops the client after a failed connection or service loss. Main thread only. */
    private fun resetClient() {
        connectionGeneration += 1
        connecting = false
        connected = false
        val previous = billingClient
        billingClient = null
        if (previous != null) {
            try {
                previous.endConnection()
            } catch (_: Throwable) {
                // Nothing else to release; the next command builds a fresh client.
            }
        }
    }

    /** Main thread only. */
    private fun queryProductDetails(productId: String, active: ActivePurchase) {
        val client = billingClient
        if (client == null || !connected || !client.isReady) {
            active.fail(ERROR_UNAVAILABLE)
            return
        }
        val params = QueryProductDetailsParams.newBuilder()
            .setProductList(
                listOf(
                    QueryProductDetailsParams.Product.newBuilder()
                        .setProductId(productId)
                        .setProductType(BillingClient.ProductType.SUBS)
                        .build()
                )
            )
            .build()
        try {
            client.queryProductDetailsAsync(params) { billingResult, productDetailsList ->
                main.post {
                    if (active.settled.get()) return@post
                    if (billingResult.responseCode != BillingClient.BillingResponseCode.OK) {
                        val code = if (
                            billingResult.responseCode ==
                            BillingClient.BillingResponseCode.ITEM_UNAVAILABLE
                        ) {
                            ERROR_PRODUCT_UNAVAILABLE
                        } else {
                            ERROR_PURCHASE_FAILED
                        }
                        active.fail(code)
                        return@post
                    }
                    val details = productDetailsList.firstOrNull { it.productId == productId }
                    val offerToken = details?.subscriptionOfferDetails?.firstOrNull()?.offerToken
                    if (details == null || offerToken.isNullOrEmpty()) {
                        active.fail(ERROR_PRODUCT_UNAVAILABLE)
                        return@post
                    }
                    launchFlow(client, details, offerToken, active)
                }
            }
        } catch (_: Throwable) {
            active.fail(ERROR_PURCHASE_FAILED)
        }
    }

    /** Main thread only. */
    private fun launchFlow(
        client: BillingClient,
        details: ProductDetails,
        offerToken: String,
        active: ActivePurchase,
    ) {
        val params = BillingFlowParams.newBuilder()
            .setProductDetailsParamsList(
                listOf(
                    BillingFlowParams.ProductDetailsParams.newBuilder()
                        .setProductDetails(details)
                        .setOfferToken(offerToken)
                        .build()
                )
            )
            .build()
        val host = activityRef.get()
        if (host == null || host.isFinishing || host.isDestroyed) {
            active.fail(ERROR_PURCHASE_FAILED)
            return
        }
        val result = try {
            client.launchBillingFlow(host, params)
        } catch (_: Throwable) {
            active.fail(ERROR_PURCHASE_FAILED)
            return
        }
        when (result.responseCode) {
            // The result arrives through the purchases-updated listener.
            BillingClient.BillingResponseCode.OK -> Unit
            BillingClient.BillingResponseCode.USER_CANCELED -> active.cancelled()
            BillingClient.BillingResponseCode.ITEM_UNAVAILABLE ->
                active.fail(ERROR_PRODUCT_UNAVAILABLE)
            else -> active.fail(ERROR_PURCHASE_FAILED)
        }
    }

    /** Main thread callback for both app-initiated and Play Store-initiated updates. */
    private fun handlePurchasesUpdated(
        billingResult: BillingResult,
        purchases: List<Purchase>?,
    ) {
        main.post {
            val active = activePurchase ?: return@post
            if (active.settled.get()) return@post
            when (billingResult.responseCode) {
                BillingClient.BillingResponseCode.OK -> {
                    val purchase = purchases?.firstOrNull { item ->
                        item.products.contains(active.productId)
                    }
                    if (purchase == null) {
                        active.fail(ERROR_PURCHASE_FAILED)
                        return@post
                    }
                    when (purchase.purchaseState) {
                        Purchase.PurchaseState.PURCHASED -> {
                            val token = purchase.purchaseToken
                            if (token.isNullOrEmpty()) {
                                active.fail(ERROR_PURCHASE_FAILED)
                            } else {
                                active.succeed(token)
                            }
                        }
                        Purchase.PurchaseState.PENDING -> active.pending()
                        else -> active.fail(ERROR_PURCHASE_FAILED)
                    }
                }
                BillingClient.BillingResponseCode.USER_CANCELED -> active.cancelled()
                BillingClient.BillingResponseCode.ITEM_UNAVAILABLE ->
                    active.fail(ERROR_PRODUCT_UNAVAILABLE)
                else -> active.fail(ERROR_PURCHASE_FAILED)
            }
        }
    }

    /** Main thread only. */
    private fun querySubscriptions(
        client: BillingClient,
        resolveOnce: (JSObject) -> Unit,
        rejectOnce: (String) -> Unit,
    ) {
        val params = QueryPurchasesParams.newBuilder()
            .setProductType(BillingClient.ProductType.SUBS)
            .build()
        try {
            client.queryPurchasesAsync(params) { billingResult, purchases ->
                if (billingResult.responseCode != BillingClient.BillingResponseCode.OK) {
                    rejectOnce(ERROR_QUERY_FAILED)
                } else {
                    val reply = try {
                        buildPurchasesReply(purchases)
                    } catch (_: Throwable) {
                        null
                    }
                    if (reply == null) {
                        rejectOnce(ERROR_QUERY_FAILED)
                    } else {
                        resolveOnce(reply)
                    }
                }
            }
        } catch (_: Throwable) {
            rejectOnce(ERROR_QUERY_FAILED)
        }
    }

    /**
     * Maps Play purchases to the wire shape. An unspecified state or a missing
     * product/token fails the whole query instead of being silently dropped.
     */
    private fun buildPurchasesReply(purchases: List<Purchase>): JSObject? {
        val items = JSONArray()
        for (purchase in purchases) {
            val state = when (purchase.purchaseState) {
                Purchase.PurchaseState.PURCHASED -> "purchased"
                Purchase.PurchaseState.PENDING -> "pending"
                else -> return null
            }
            val productId = purchase.products.firstOrNull()
            if (productId.isNullOrEmpty()) return null
            val token = purchase.purchaseToken
            if (token.isNullOrEmpty()) return null
            val item = JSObject()
            item.put("productId", productId)
            item.put("purchaseToken", token)
            item.put("purchaseState", state)
            items.put(item)
        }
        val reply = JSObject()
        reply.put("purchases", items)
        return reply
    }

    private fun validProductId(value: String): Boolean =
        value.isNotEmpty() &&
            value.length <= MAX_PRODUCT_ID_CHARS &&
            value.all { ch ->
                ch in 'a'..'z' ||
                    ch in 'A'..'Z' ||
                    ch in '0'..'9' ||
                    ch == '_' ||
                    ch == '.' ||
                    ch == '-'
            }

    private inner class ActivePurchase(
        val productId: String,
        private val invoke: Invoke,
    ) {
        val settled = AtomicBoolean(false)
        private val watchdog = Runnable { fail(ERROR_UNAVAILABLE) }

        fun arm() {
            main.postDelayed(watchdog, PURCHASE_WATCHDOG_MILLIS)
        }

        fun succeed(token: String) {
            finish {
                val payload = JSObject()
                payload.put("status", "success")
                payload.put("productId", productId)
                payload.put("purchaseToken", token)
                invoke.resolve(payload)
            }
        }

        fun pending() = settleStatus("pending")

        fun cancelled() = settleStatus("cancelled")

        private fun settleStatus(status: String) {
            finish {
                val payload = JSObject()
                payload.put("status", status)
                invoke.resolve(payload)
            }
        }

        fun fail(code: String) {
            finish { invoke.reject(code, code) }
        }

        private fun finish(action: () -> Unit) {
            if (!settled.compareAndSet(false, true)) return
            main.removeCallbacks(watchdog)
            if (activePurchase === this) activePurchase = null
            purchaseInFlight.set(false)
            try {
                action()
            } catch (_: Throwable) {
                // The request is already settled; never surface native details.
            }
        }
    }

    private companion object {
        const val MAX_PRODUCT_ID_CHARS = 128
        const val PURCHASE_WATCHDOG_MILLIS = 15 * 60 * 1000L
        const val ERROR_INVALID_REQUEST = "invalid_request"
        const val ERROR_UNAVAILABLE = "unavailable"
        const val ERROR_PRODUCT_UNAVAILABLE = "product-unavailable"
        const val ERROR_PURCHASE_FAILED = "purchase-failed"
        const val ERROR_PURCHASE_IN_PROGRESS = "purchase-in-progress"
        const val ERROR_QUERY_FAILED = "query-failed"
    }
}
