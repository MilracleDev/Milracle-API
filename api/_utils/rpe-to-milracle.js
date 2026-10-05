
export function rpeToMilracle(rpeJson) {
  const milracle = {
    bpms: [],
    lines: [],
    storyboardObjects: [],
    animations: [] // Top-level animations array
  };

  // 1. Convert BPMs
  // RPE BPMList: [{ bpm: number, startTime: [beat_integer, beat_numerator, beat_denominator] }]
  // Milracle BPMs: [{ start: seconds, bpm: number, beatsPerBar: number }]

  // Helper to convert RPE beat array to float beat
  const getBeat = (beatArr) => {
    if (!Array.isArray(beatArr)) return beatArr || 0;
    return beatArr[0] + (beatArr[1] / beatArr[2]);
  };

  // Sort BPMs by time
  const sortedBPMs = (rpeJson.BPMList || []).map(b => ({
    beat: getBeat(b.startTime),
    bpm: b.bpm
  })).sort((a, b) => a.beat - b.beat);

  // Calculate seconds for each BPM change
  let currentSec = 0;
  let currentBeat = 0;
  let currentBpm = sortedBPMs[0]?.bpm || 120; // Default 120

  const bpmsWithSec = sortedBPMs.map((b) => {
    const beatDiff = b.beat - currentBeat;
    const secDiff = (beatDiff * 60) / currentBpm;
    currentSec += secDiff;
    currentBeat = b.beat;
    currentBpm = b.bpm;

    return {
      start: currentSec,
      bpm: b.bpm,
      beatsPerBar: 4 // Default
    };
  });

  milracle.bpms = bpmsWithSec;

  // Helper to convert beat to seconds
  const beatToSec = (beat) => {
    let sec = 0;
    let lastBeat = 0;
    let lastBpm = sortedBPMs[0]?.bpm || 120;

    for (const b of sortedBPMs) {
      if (beat < b.beat) break;
      const beatDiff = b.beat - lastBeat;
      sec += (beatDiff * 60) / lastBpm;
      lastBeat = b.beat;
      lastBpm = b.bpm;
    }

    const remainingBeat = beat - lastBeat;
    sec += (remainingBeat * 60) / lastBpm;
    return sec;
  };

  // 2. Convert Lines and Notes
  if (rpeJson.judgeLineList) {
    rpeJson.judgeLineList.forEach((rpeLine, lineIndex) => {
      const milLine = {
        notes: [],
        // animations are moved to top-level
      };

      if (rpeLine.notes) {
        milLine.notes = rpeLine.notes.map((n, idx) => {
          const startTime = beatToSec(getBeat(n.startTime));
          // RPE: 1=Tap 2=Drag 3=Hold 4=Flick；MilLune 枚举只有 Hit=0 / Drag=1
          //（对齐 MiluneLoader phi2mil：Tap/Hold/Flick → Hit，Drag → Drag）
          const type = n.type === 2 ? 1 : 0;
          // RPE hold 的时长在 holdTime（拍），不是 endTime；缺失时回退 endTime
          const endTime = (n.type === 3 && n.holdTime != null)
            ? startTime + beatToSec(getBeat(n.holdTime))
            : beatToSec(getBeat(n.endTime));

          return {
            index: idx,
            type: type,
            startTime: startTime,
            endTime: endTime,
            isFake: n.isFake || false,
            isAlwaysPerfect: false, // Default
            // Additional properties if needed
            positionX: n.positionX,
            speed: n.speed,
            bpm: currentBpm // Placeholder, might need actual BPM at note time
          };
        });
      }

      milracle.lines.push(milLine);

      // Convert Events/Animations
      // RPE eventLayers -> Milracle animations
      // Milracle AnimationItem: { fromBeat, toBeat, key, fv, tv, ease, data, i1, ... }

      if (rpeLine.eventLayers) {
        rpeLine.eventLayers.forEach(layer => {
            // Process each type of event
            // 1. Move X
            if (layer.moveXEvents) {
                layer.moveXEvents.forEach(e => {
                    milracle.animations.push(convertRpeEvent(e, 0, lineIndex)); // PositionX
                });
            }
            // 2. Move Y
            if (layer.moveYEvents) {
                layer.moveYEvents.forEach(e => {
                    milracle.animations.push(convertRpeEvent(e, 1, lineIndex)); // PositionY
                });
            }
            // 3. Rotate
            if (layer.rotateEvents) {
                layer.rotateEvents.forEach(e => {
                    milracle.animations.push(convertRpeEvent(e, 4, lineIndex)); // Rotation
                });
            }
            // 4. Alpha
            if (layer.alphaEvents) {
                layer.alphaEvents.forEach(e => {
                    milracle.animations.push(convertRpeEvent(e, 2, lineIndex)); // Transparency
                });
            }
            // 5. Speed
            if (layer.speedEvents) {
                layer.speedEvents.forEach(e => {
                    milracle.animations.push(convertRpeEvent(e, 12, lineIndex)); // Speed
                });
            }
        });
      }
    });
  }

  return milracle;
}

function convertRpeEvent(rpeEvent, key, lineIndex) {
    // RPE beat is [integer, numerator, denominator] or number
    const getBeat = (beatArr) => {
        if (!Array.isArray(beatArr)) return beatArr || 0;
        return beatArr[0] + (beatArr[1] / beatArr[2]);
    };

    // Easing Mapping (Placeholder)
    // RPE Easing Types: 1 (Linear), 2 (OutSine?), etc.
    // Milracle Easing: ease (type), press (direction?)
    // TODO: Implement correct mapping if available.
    // For now, we pass RPE type as 'ease' and 0 as 'press'.

    return {
        bpmId: 0,
        fromBeat: getBeat(rpeEvent.startTime),
        toBeat: getBeat(rpeEvent.endTime),
        key: key,
        fv: rpeEvent.start,
        tv: rpeEvent.end,
        data: 0, // EnumAnimationDataType.Line
        i1: lineIndex,
        press: 0,
        ease: rpeEvent.easingType || 1,
        valueExpression: false,
        customEaseExpression: "",
        easeclipl: rpeEvent.easingLeft || 0,
        easeclipr: rpeEvent.easingRight || 1,
    };
}
