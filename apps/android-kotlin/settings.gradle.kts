pluginManagement {
    // GitHub Actions 上不用国内镜像：阿里云偶尔返回 5xx（例如 bcutil-jdk18on 的 502），
    // Gradle 对 5xx 不会继续尝试下一个仓库；CI 直接用官方仓库更稳，本地仍优先走镜像。
    val useMirrors = System.getenv("CI") != "true"
    repositories {
        if (useMirrors) {
            maven { url = uri("https://maven.aliyun.com/repository/google") }
            maven { url = uri("https://maven.aliyun.com/repository/public") }
            maven { url = uri("https://maven.aliyun.com/repository/gradle-plugin") }
        }
        google()
        if (System.getenv("CI") == "true") {
            // Google-hosted Maven Central mirror reduces CI 429 throttling; keep
            // Maven Central as the canonical fallback for artifacts not mirrored.
            maven { url = uri("https://maven-central.storage-download.googleapis.com/maven2") }
        }
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    val useMirrors = System.getenv("CI") != "true"
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        if (useMirrors) {
            maven { url = uri("https://maven.aliyun.com/repository/google") }
            maven { url = uri("https://maven.aliyun.com/repository/public") }
        }
        google()
        if (System.getenv("CI") == "true") {
            // Keep the same mirror order for app/test dependencies as for plugins.
            maven { url = uri("https://maven-central.storage-download.googleapis.com/maven2") }
        }
        mavenCentral()
    }
}

rootProject.name = "WhaleChat"
include(":app")
