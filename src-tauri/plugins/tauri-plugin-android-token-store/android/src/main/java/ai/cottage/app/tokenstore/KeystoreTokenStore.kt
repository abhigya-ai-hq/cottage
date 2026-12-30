package ai.cottage.app.tokenstore

import android.content.Context
import android.content.SharedPreferences
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.GeneralSecurityException
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Encrypts the M1 session token with a non-exportable Android Keystore key.
 *
 * Envelope layout: version byte `0x01`, 12-byte GCM IV, ciphertext and tag.
 * The envelope is Base64 (`NO_WRAP`) in a private preference. There is no
 * plaintext copy and no fallback store.
 *
 * A missing key, an unreadable envelope, a bad tag, bad Base64 or an unknown
 * version all mean "signed out": the preference is deleted and `null` is
 * returned so the user can sign in again. The Keystore key is kept on a read
 * failure; only `delete()` removes it. That covers app-data restores, Keystore
 * resets and future format changes. Never log a token, IV, plaintext or
 * ciphertext.
 *
 * The same envelope also stores named secrets, one Keystore key per name. Those
 * hold connector tokens, which are multi-entry and outlive a sign-out.
 */
internal class KeystoreTokenStore(context: Context) {
    private val preferences: SharedPreferences =
        context.applicationContext.getSharedPreferences(PREFERENCES_NAME, Context.MODE_PRIVATE)

    fun load(): String? = read(TOKEN_KEY, ALIAS, AAD)

    fun save(token: String) {
        require(token.isNotBlank()) { "empty token" }
        // A failed write must leave the previous envelope untouched.
        write(TOKEN_KEY, ALIAS, AAD, token)
    }

    /**
     * Reads one named secret, such as a connector token.
     *
     * Each name owns a Keystore key and its own authenticated data, so an
     * envelope cannot be moved to a different name and still decrypt.
     */
    fun loadSecret(name: String): String? {
        requireSecretName(name)
        return read(secretPreferenceKey(name), secretAlias(name), secretAad(name))
    }

    fun saveSecret(name: String, value: String) {
        requireSecretName(name)
        require(value.isNotBlank()) { "empty secret" }
        write(secretPreferenceKey(name), secretAlias(name), secretAad(name), value)
    }

    fun deleteSecret(name: String) {
        requireSecretName(name)
        remove(secretPreferenceKey(name), secretAlias(name))
    }

    private fun read(preferenceKey: String, alias: String, aad: ByteArray): String? {
        val value = try {
            val encoded = preferences.getString(preferenceKey, null) ?: return null
            decrypt(encoded, alias, aad)
        } catch (_: GeneralSecurityException) {
            null
        } catch (_: RuntimeException) {
            // Bad Base64, a non-string preference, and unchecked Keystore
            // provider failures all mean the session cannot be read.
            null
        }
        if (value.isNullOrBlank()) {
            preferences.edit().remove(preferenceKey).commit()
            return null
        }
        return value
    }

    private fun write(preferenceKey: String, alias: String, aad: ByteArray, value: String) {
        val key = existingKey(alias) ?: generateKey(alias)
        val cipher = Cipher.getInstance(TRANSFORMATION)
        // Randomized encryption is required, so the IV comes from the cipher.
        cipher.init(Cipher.ENCRYPT_MODE, key)
        cipher.updateAAD(aad)
        val ciphertext = cipher.doFinal(value.toByteArray(Charsets.UTF_8))
        val iv = cipher.iv
        require(iv.size == IV_SIZE) { "unexpected IV length" }

        val envelope = ByteArray(VERSION_SIZE + IV_SIZE + ciphertext.size)
        envelope[VERSION_INDEX] = VERSION
        iv.copyInto(envelope, destinationOffset = VERSION_SIZE)
        ciphertext.copyInto(envelope, destinationOffset = VERSION_SIZE + IV_SIZE)

        val encoded = Base64.encodeToString(envelope, Base64.NO_WRAP)
        if (!preferences.edit().putString(preferenceKey, encoded).commit()) {
            throw GeneralSecurityException("token preference write failed")
        }
    }

    fun delete() = remove(TOKEN_KEY, ALIAS)

    private fun remove(preferenceKey: String, alias: String) {
        if (!preferences.edit().remove(preferenceKey).commit()) {
            throw GeneralSecurityException("token preference delete failed")
        }
        // The preference is gone, so a leftover key holds no token material.
        try {
            keyStore().deleteEntry(alias)
        } catch (_: GeneralSecurityException) {
            // Deleting an entry that is already gone is success.
        }
    }

    private fun decrypt(encoded: String, alias: String, aad: ByteArray): String? {
        val envelope = Base64.decode(encoded, Base64.NO_WRAP)
        if (envelope.size < MIN_ENVELOPE_SIZE || envelope[VERSION_INDEX] != VERSION) {
            return null
        }
        val iv = envelope.copyOfRange(VERSION_SIZE, VERSION_SIZE + IV_SIZE)
        val ciphertext = envelope.copyOfRange(VERSION_SIZE + IV_SIZE, envelope.size)
        // A missing key means the ciphertext can never be read again.
        val key = existingKey(alias) ?: return null

        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(TAG_LENGTH_BITS, iv))
        cipher.updateAAD(aad)
        return String(cipher.doFinal(ciphertext), Charsets.UTF_8)
    }

    private fun secretPreferenceKey(name: String): String = SECRET_KEY_PREFIX + name

    private fun secretAlias(name: String): String = SECRET_ALIAS_PREFIX + name

    private fun secretAad(name: String): ByteArray =
        (SECRET_AAD_PREFIX + name + AAD_SUFFIX).toByteArray(Charsets.UTF_8)

    private fun requireSecretName(name: String) {
        require(SECRET_NAME.matches(name)) { "invalid secret name" }
    }

    private fun existingKey(alias: String): SecretKey? = keyStore().getKey(alias, null) as? SecretKey

    private fun generateKey(alias: String): SecretKey {
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
        generator.init(
            KeyGenParameterSpec.Builder(
                alias,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(KEY_SIZE_BITS)
                .setRandomizedEncryptionRequired(true)
                // A secure lock screen must not be a prerequisite for sign-in.
                .setUserAuthenticationRequired(false)
                .build()
        )
        return generator.generateKey()
    }

    private fun keyStore(): KeyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply {
        load(null, null)
    }

    private companion object {
        const val PREFERENCES_NAME = "ai.cottage.app.token-store"
        const val TOKEN_KEY = "m1-session-token"
        const val ALIAS = "ai.cottage.app:m1-session-token"
        const val ANDROID_KEYSTORE = "AndroidKeyStore"
        const val TRANSFORMATION = "AES/GCM/NoPadding"
        const val KEY_SIZE_BITS = 256
        const val TAG_LENGTH_BITS = 128
        const val VERSION_SIZE = 1
        const val VERSION_INDEX = 0
        const val IV_SIZE = 12
        const val MIN_ENVELOPE_SIZE = VERSION_SIZE + IV_SIZE + TAG_LENGTH_BITS / 8
        val VERSION: Byte = 0x01
        val AAD = "ai.cottage.app|m1-session-token|v1".toByteArray(Charsets.UTF_8)
        const val SECRET_KEY_PREFIX = "connector-secret:"
        const val SECRET_ALIAS_PREFIX = "ai.cottage.app:connector-secret:"
        const val SECRET_AAD_PREFIX = "ai.cottage.app|connector-secret|"
        const val AAD_SUFFIX = "|v1"
        /** Names come from Rust, which uses catalog ids and account ids. */
        val SECRET_NAME = Regex("[^\\s/\\\\]{1,200}")
    }
}
