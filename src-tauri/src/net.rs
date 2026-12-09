//! One HTTP client for model downloads and both servers.
//!
//! reqwest checks certificates with the OS verifier, which on Android needs a
//! JVM handle and a Kotlin helper set up first; without them the first HTTPS
//! request panics. There the client trusts Mozilla's root list instead.

use std::sync::OnceLock;

/// Model ids OpenRouter offers, sorted; speech-to-text ones when
/// `transcription`, chat models otherwise. The list is public, no key needed.
pub async fn openrouter_models(transcription: bool) -> anyhow::Result<Vec<String>> {
    use anyhow::Context;
    #[derive(serde::Deserialize)]
    struct List {
        data: Vec<Model>,
    }
    #[derive(serde::Deserialize)]
    struct Model {
        id: String,
    }
    let base = crate::settings::OPENROUTER_URL;
    let url = if transcription {
        format!("{base}/models?output_modalities=transcription")
    } else {
        format!("{base}/models")
    };
    let resp = client()
        .get(url)
        .timeout(std::time::Duration::from_secs(15))
        .send()
        .await
        .context("couldn't reach OpenRouter")?
        .error_for_status()?;
    let list: List = resp.json().await.context("unexpected answer from OpenRouter")?;
    let mut ids: Vec<String> = list.data.into_iter().map(|m| m.id).collect();
    ids.sort();
    ids.dedup();
    Ok(ids)
}

pub fn client() -> reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(build).clone()
}

#[cfg(not(target_os = "android"))]
fn build() -> reqwest::Client {
    reqwest::Client::new()
}

#[cfg(target_os = "android")]
fn build() -> reqwest::Client {
    let roots = webpki_root_certs::TLS_SERVER_ROOT_CERTS
        .iter()
        .filter_map(|der| reqwest::Certificate::from_der(der).ok());
    reqwest::Client::builder()
        .tls_certs_only(roots)
        .build()
        .unwrap_or_else(|e| {
            log::error!("HTTP client: {e}");
            reqwest::Client::new()
        })
}
