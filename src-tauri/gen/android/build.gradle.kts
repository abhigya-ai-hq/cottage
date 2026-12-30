buildscript {
    repositories {
        google()
        mavenCentral()
    }
    dependencies {
        classpath("com.android.tools.build:gradle:8.10.1")
        classpath("org.jetbrains.kotlin:kotlin-gradle-plugin:1.9.25")
    }
}

fun rustlsPlatformVerifierMaven(): java.io.File {
    val metadata = providers.exec {
        workingDir = file("../..")
        commandLine(
            "cargo",
            "metadata",
            "--format-version",
            "1",
            "--filter-platform",
            "aarch64-linux-android",
            "--manifest-path",
            "Cargo.toml"
        )
    }.standardOutput.asText.get()
    val manifestPath = Regex("\"manifest_path\"\\s*:\\s*\"([^\"]*rustls-platform-verifier-android[^\"]*)\"")
        .find(metadata)?.groupValues?.get(1)
    return java.io.File(
        requireNotNull(manifestPath) {
            "rustls-platform-verifier-android is missing from cargo metadata"
        }
    ).parentFile.resolve("maven")
}

allprojects {
    repositories {
        google()
        mavenCentral()
        maven {
            url = uri(rustlsPlatformVerifierMaven())
            metadataSources { artifact() }
        }
    }
}

tasks.register("clean").configure {
    delete("build")
}
