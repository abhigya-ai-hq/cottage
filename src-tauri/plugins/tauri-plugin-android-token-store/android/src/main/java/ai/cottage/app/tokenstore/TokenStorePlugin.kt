package ai.cottage.app.tokenstore

import android.app.Activity
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Arguments for `saveToken`. Jackson's mapper has no Kotlin module, so this must
 * be a no-argument class with a mutable, late-initialized property.
 */
@InvokeArg
class SaveArgs {
    lateinit var token: String
}

/** Arguments for the named-secret commands. */
@InvokeArg
class SecretNameArgs {
    lateinit var name: String
}

@InvokeArg
class SecretValueArgs {
    lateinit var name: String
    lateinit var value: String
}

/**
 * Native half of the M1 token store. Rust calls these commands directly; no
 * capability exposes them to the webview.
 */
@TauriPlugin
class TokenStorePlugin(activity: Activity) : Plugin(activity) {
    // Process-scoped and deliberately never shut down: Tauri keeps the plugin
    // instance across activity recreation, and a shut-down executor would
    // permanently break the store.
    private val executor = Executors.newSingleThreadExecutor()
    private val store = KeystoreTokenStore(activity.applicationContext)

    @Command
    fun loadToken(invoke: Invoke) {
        run(invoke) { store.load() }
    }

    @Command
    fun saveToken(invoke: Invoke) {
        run(invoke) {
            val args = invoke.parseArgs(SaveArgs::class.java)
            store.save(args.token)
            null
        }
    }

    @Command
    fun deleteToken(invoke: Invoke) {
        run(invoke) {
            store.delete()
            null
        }
    }

    @Command
    fun loadSecret(invoke: Invoke) {
        run(invoke) {
            val args = invoke.parseArgs(SecretNameArgs::class.java)
            store.loadSecret(args.name)
        }
    }

    @Command
    fun saveSecret(invoke: Invoke) {
        run(invoke) {
            val args = invoke.parseArgs(SecretValueArgs::class.java)
            store.saveSecret(args.name, args.value)
            null
        }
    }

    @Command
    fun deleteSecret(invoke: Invoke) {
        run(invoke) {
            val args = invoke.parseArgs(SecretNameArgs::class.java)
            store.deleteSecret(args.name)
            null
        }
    }

    /**
     * Runs one command on the store executor and sends exactly one response.
     * Tauri's `PluginManager` only catches synchronous dispatch errors, so the
     * settled guard and the rejection catch are both required.
     */
    private fun run(invoke: Invoke, block: () -> String?) {
        try {
            executor.execute {
                val settled = AtomicBoolean(false)
                try {
                    val token = block()
                    if (settled.compareAndSet(false, true)) {
                        if (token == null) {
                            invoke.resolve()
                        } else {
                            invoke.resolveObject(token)
                        }
                    }
                } catch (_: Throwable) {
                    // Never surface the exception text or token material.
                    if (settled.compareAndSet(false, true)) {
                        // The two-argument overload sets `code`; `reject(msg)`
                        // only sets `message`, which Rust cannot map.
                        invoke.reject(ERROR_STORAGE, ERROR_STORAGE)
                    }
                }
            }
        } catch (_: RejectedExecutionException) {
            invoke.reject(ERROR_UNAVAILABLE, ERROR_UNAVAILABLE)
        }
    }

    private companion object {
        const val ERROR_STORAGE = "storage"
        const val ERROR_UNAVAILABLE = "unavailable"
    }
}
