plugins {
    id("com.android.library")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "ai.cottage.app.authsession"
    compileSdk = 36

    defaultConfig {
        minSdk = 24
        consumerProguardFiles("consumer-rules.pro")
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }

    // The app pins Kotlin 1.9.25, so the Kotlin 2.x compilerOptions DSL is not
    // available here.
    kotlinOptions {
        jvmTarget = "1.8"
    }
}

dependencies {
    implementation(project(":tauri-android"))
    // Plugin's public API references AppCompatActivity; keep this module
    // compilable on its own.
    implementation("androidx.appcompat:appcompat:1.6.1")
    // Auth Tab (androidx.browser.auth) was added after 1.8.0, so this is the
    // first release that can still fall back to Custom Tabs on the same API.
    implementation("androidx.browser:browser:1.9.0")
    implementation("androidx.activity:activity:1.9.0")
}
