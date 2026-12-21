//! Smoke test against one running hub: the radio plays its generated tone
//! into a room and this program, a listener in the same room, must decode
//! at least 100 frames with tone energy and see the radio stand at its
//! position. Nothing touches an audio device.
//!
//!   WAVVON_SMOKE_HUB=http://localhost:3400 cargo run --example smoke
//!
//! The seed identity (default `5a` repeated) must be a hub owner: a bare key,
//! it only administers. The listener and the radio are program identities,
//! since a bare key cannot join voice; the listener holds a role with
//! channels.manage to draw the zone. Build the radio first (`cargo build`);
//! the example starts it from the same target directory.

use std::time::Duration;

use wavvon_sdk::voice::VoiceEvent;
use wavvon_sdk::{Client, ConnectOptions, CreateIdentityOptions, Identity};

type Out = Result<(), Box<dyn std::error::Error>>;

fn program(label: &str) -> Result<Identity, wavvon_sdk::Error> {
    Identity::create_program(CreateIdentityOptions {
        device_label: label.into(),
        ..Default::default()
    })
}

async fn invite_for(
    owner: &Client,
    identity_id: &str,
    role: Option<String>,
) -> Result<String, Box<dyn std::error::Error>> {
    let key = identity_id.to_string();
    let invite = owner
        .call(|api| {
            let (key, role) = (key.clone(), role.clone());
            async move {
                api.create_invite()
                    .body_map(|b| b.bound_pubkey(Some(key)).grant_role_id(role))
                    .send()
                    .await
            }
        })
        .await?
        .into_inner();
    Ok(invite.code)
}

#[tokio::main]
async fn main() -> Out {
    let hub = std::env::var("WAVVON_SMOKE_HUB").map_err(|_| "set WAVVON_SMOKE_HUB")?;
    let owner_seed = std::env::var("WAVVON_SMOKE_SEED").unwrap_or_else(|_| "5a".repeat(32));
    let owner = Client::connect(
        &hub,
        Identity::from_seed_hex(&owner_seed)?,
        ConnectOptions::default(),
    )
    .await?;
    let radio_identity = program("radio")?;
    let radio_key = radio_identity.identity_id();
    let key_file =
        std::env::temp_dir().join(format!("wavvon-radio-smoke-{}.json", &radio_key[..12]));
    std::fs::write(&key_file, radio_identity.to_json().ok_or("no key file")?)?;

    let name = format!("radio-smoke-{}", &radio_key[..6]);
    {
        let name = name.clone();
        owner
            .call(|api| {
                let name = name.clone();
                async move {
                    api.create_channel()
                        .body_map(|x| x.name(name).channel_type("voice".to_string()))
                        .send()
                        .await
                }
            })
            .await?;
    }
    let channel = owner
        .call(|api| async move { api.list_channels().send().await })
        .await?
        .into_inner()
        .iter()
        .find(|c| c.name == name)
        .map(|c| c.id.clone())
        .ok_or("created voice channel is not listed")?;
    let invite = invite_for(&owner, &radio_key, None).await?;

    let role = owner
        .call(|api| async move {
            api.create_role()
                .body_map(|r| {
                    r.name("radio-smoke-zones".to_string())
                        .priority(10)
                        .permissions(vec!["channels.manage".to_string()])
                })
                .send()
                .await
        })
        .await?
        .into_inner()
        .id;
    let listener_identity = program("radio smoke listener")?;
    let listener_invite = invite_for(&owner, &listener_identity.identity_id(), Some(role)).await?;
    let listener = Client::connect(
        &hub,
        listener_identity,
        ConnectOptions {
            invite_code: Some(listener_invite),
            ..Default::default()
        },
    )
    .await?;
    let voice = listener.join_voice(&channel).await?;
    voice
        .create_zone(
            "radio-zone",
            "radio",
            "2d",
            serde_json::json!({}),
            "any_channel_member",
        )
        .await?;

    let exe = std::env::current_exe()?;
    let bin = exe
        .parent()
        .and_then(|p| p.parent())
        .ok_or("no target dir")?
        .join(format!("wavvon-radio{}", std::env::consts::EXE_SUFFIX));
    let mut radio = tokio::process::Command::new(bin)
        .env("WAVVON_HUB_URL", &hub)
        .env("WAVVON_IDENTITY_FILE", &key_file)
        .env("WAVVON_INVITE", invite)
        .env("RADIO_CHANNEL", &channel)
        .env("RADIO_SOURCE", "tone")
        .env("RADIO_POSITION", "3,4")
        .kill_on_drop(true)
        .spawn()?;

    let (mut loud, mut quiet, mut stood) = (0usize, 0usize, false);
    let result = tokio::time::timeout(Duration::from_secs(30), async {
        while let Some(ev) = voice.next().await {
            match ev? {
                VoiceEvent::Audio(a) if a.from == radio_key => {
                    let pcm = a.pcm.as_deref().unwrap_or_default();
                    let energy = pcm.iter().map(|x| x * x).sum::<f32>() / pcm.len().max(1) as f32;
                    if energy >= 1e-4 {
                        loud += 1;
                    } else {
                        quiet += 1;
                    }
                }
                VoiceEvent::Position {
                    public_key,
                    position,
                    ..
                } if public_key == radio_key && position == [3.0, 4.0] => stood = true,
                _ => {}
            }
            if loud >= 100 && stood {
                return Ok::<_, wavvon_sdk::Error>(());
            }
        }
        Ok(())
    })
    .await;
    radio.kill().await?;
    let _ = std::fs::remove_file(&key_file);
    result.map_err(|_| format!("timed out: {loud} loud frames, stood: {stood}"))??;
    println!("decoded {loud} frames with tone energy ({quiet} quiet); radio stood at 3,4");
    println!("RADIO SMOKE OK");
    voice.leave().await?;
    Ok(())
}
