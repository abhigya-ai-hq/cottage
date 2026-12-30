plugins {
    id("com.android.library")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "ai.cottage.app.save"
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
    // The Tauri plugin manager registers its activity-result launchers through
    // androidx.activity. Keep the same version as the auth-session plugin.
    implementation("androidx.activity:activity:1.9.0")
    testImplementation("junit:junit:4.13.2")
}
