package ai.cottage.app.tokenstore

import android.content.Context
import android.util.Base64
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.security.KeyStore
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class KeystoreTokenStoreTest {
    private lateinit var context: Context
    private lateinit var store: KeystoreTokenStore

    @Before
    fun setUp() {
        context = InstrumentationRegistry.getInstrumentation().targetContext
        store = KeystoreTokenStore(context)
        store.delete()
        store.deleteSecret(GMAIL)
        store.deleteSecret(DRIVE)
    }

    @After
    fun tearDown() {
        store.delete()
        store.deleteSecret(GMAIL)
        store.deleteSecret(DRIVE)
    }

    @Test
    fun roundTripsAndOverwrites() {
        store.save("first-token")
        assertEquals("first-token", store.load())

        store.save("second-token")
        assertEquals("second-token", store.load())
    }

    @Test
    fun deleteIsIdempotentAndLeavesNoToken() {
        store.save("token")
        store.delete()
        assertNull(store.load())

        store.delete()
        assertNull(store.load())
    }

    @Test(expected = IllegalArgumentException::class)
    fun rejectsABlankToken() {
        store.save("   ")
    }

    @Test
    fun aFailedSaveKeepsThePreviousToken() {
        store.save("token")
        try {
            store.save("   ")
            throw AssertionError("blank save should fail")
        } catch (_: IllegalArgumentException) {
            // Expected.
        }
        assertEquals("token", store.load())
    }

    @Test
    fun tamperedCiphertextIsTreatedAsSignedOut() {
        store.save("token")
        val prefs = preferences()
        val envelope = Base64.decode(prefs.getString(TOKEN_KEY, null), Base64.NO_WRAP)
        envelope[envelope.size - 1] = (envelope[envelope.size - 1].toInt() xor 0x01).toByte()
        write(prefs, Base64.encodeToString(envelope, Base64.NO_WRAP))

        assertNull(store.load())
        assertFalse(prefs.contains(TOKEN_KEY))
        // A read failure drops the envelope but keeps the key for the next save.
        val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null, null) }
        assertTrue(keyStore.containsAlias(ALIAS))
    }

    @Test
    fun unknownVersionIsTreatedAsSignedOut() {
        store.save("token")
        val prefs = preferences()
        val envelope = Base64.decode(prefs.getString(TOKEN_KEY, null), Base64.NO_WRAP)
        envelope[0] = 0x02.toByte()
        write(prefs, Base64.encodeToString(envelope, Base64.NO_WRAP))

        assertNull(store.load())
        assertFalse(prefs.contains(TOKEN_KEY))
    }

    @Test
    fun badBase64IsTreatedAsSignedOut() {
        val prefs = preferences()
        write(prefs, "not-base64!!")

        assertNull(store.load())
        assertFalse(prefs.contains(TOKEN_KEY))
    }

    @Test
    fun aDeletedKeyIsTreatedAsSignedOut() {
        store.save("token")
        val prefs = preferences()
        assertTrue(prefs.contains(TOKEN_KEY))

        KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null, null) }.deleteEntry(ALIAS)

        assertNull(store.load())
        assertFalse(prefs.contains(TOKEN_KEY))
    }

    @Test
    fun aSequentialExecutorKeepsTheLastWrite() {
        // The plugin serializes every native call on one executor. This mirrors
        // that contract: writes and the following read see whole envelopes only.
        val executor = Executors.newSingleThreadExecutor()
        try {
            listOf("one", "two", "three").forEach { token ->
                executor.execute { store.save(token) }
            }
            val loaded = executor.submit<String?> { store.load() }.get(10, TimeUnit.SECONDS)
            assertEquals("three", loaded)
        } finally {
            executor.shutdownNow()
        }
    }

    @Test
    fun namedSecretsStayApart() {
        store.saveSecret(GMAIL, "gmail-token")
        store.saveSecret(DRIVE, "drive-token")

        assertEquals("gmail-token", store.loadSecret(GMAIL))
        assertEquals("drive-token", store.loadSecret(DRIVE))

        store.deleteSecret(GMAIL)
        assertNull(store.loadSecret(GMAIL))
        assertEquals("drive-token", store.loadSecret(DRIVE))
    }

    @Test
    fun namedSecretsDoNotTouchTheSessionToken() {
        store.save("session-token")
        store.saveSecret(GMAIL, "gmail-token")

        assertEquals("session-token", store.load())

        store.deleteSecret(GMAIL)
        assertEquals("session-token", store.load())
    }

    @Test(expected = IllegalArgumentException::class)
    fun rejectsABlankNamedSecret() {
        store.saveSecret(GMAIL, "   ")
    }

    @Test
    fun unknownNamedSecretIsAbsent() {
        assertNull(store.loadSecret(GMAIL))
        store.deleteSecret(GMAIL)
        assertNull(store.loadSecret(GMAIL))
    }

    private fun preferences() = context.getSharedPreferences(PREFERENCES_NAME, Context.MODE_PRIVATE)

    private fun write(prefs: android.content.SharedPreferences, value: String) {
        assertTrue(prefs.edit().putString(TOKEN_KEY, value).commit())
    }

    private companion object {
        const val GMAIL = "cottage.connector.gmail.account-1"
        const val DRIVE = "cottage.connector.drive.account-1"
        // On-disk contract, duplicated here on purpose.
        const val PREFERENCES_NAME = "ai.cottage.app.token-store"
        const val TOKEN_KEY = "m1-session-token"
        const val ALIAS = "ai.cottage.app:m1-session-token"
        const val ANDROID_KEYSTORE = "AndroidKeyStore"
    }
}
