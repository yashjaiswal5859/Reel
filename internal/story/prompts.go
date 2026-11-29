package story

import (
	"fmt"
	"strings"
)

// BuildCharacterSheetPrompt creates a consistent character reference sheet prompt (REQ-026).
func BuildCharacterSheetPrompt(char CharacterProfile, style VisualStyle) (prompt, negative string) {
	preset := GetStylePreset(style)
	var parts []string
	parts = append(parts, preset.PromptDirective)

	subject := char.Name
	if strings.TrimSpace(char.EntityType) != "" {
		subject = "a " + strings.TrimSpace(char.EntityType)
	}
	parts = append(parts, fmt.Sprintf("character reference sheet of %s, front and three-quarter view on clean neutral background", subject))

	if char.PhysicalAppearance != "" {
		parts = append(parts, char.PhysicalAppearance)
	}
	if char.FaceAndHairstyle != "" {
		parts = append(parts, "face and hair: "+char.FaceAndHairstyle)
	}
	if char.Clothing != "" && !strings.EqualFold(strings.TrimSpace(char.Clothing), "none") {
		parts = append(parts, "wearing "+char.Clothing)
	}
	if char.BodyProportions != "" {
		parts = append(parts, "proportions: "+char.BodyProportions)
	}
	if len(char.Colors) > 0 {
		parts = append(parts, "signature colors: "+strings.Join(char.Colors, ", "))
	}
	if char.DistinguishingFeature != "" {
		parts = append(parts, "distinguishing features: "+char.DistinguishingFeature)
	}

	return strings.Join(parts, ", "), preset.NegativePrompt
}

// BuildScenePrompt creates a detailed scene illustration prompt incorporating style,
// Character Bible details, environment, objects, camera composition, and continuity (REQ-024).
func BuildScenePrompt(scene Scene, bible []CharacterProfile, style VisualStyle) (prompt, negative string) {
	preset := GetStylePreset(style)
	charMap := make(map[string]CharacterProfile, len(bible))
	for _, c := range bible {
		charMap[c.ID] = c
	}

	var parts []string
	parts = append(parts, preset.PromptDirective)

	if scene.Description != "" {
		parts = append(parts, groundCharacterNames(scene.Description, bible))
	}
	if scene.Location != "" {
		parts = append(parts, "setting: "+scene.Location)
	}

	for _, cid := range scene.CharacterIDs {
		if c, ok := charMap[cid]; ok {
			parts = append(parts, "character: "+formatCharacterVisual(c))
		}
	}

	if len(scene.Objects) > 0 {
		parts = append(parts, "objects: "+strings.Join(scene.Objects, ", "))
	}
	if len(scene.Continuity.ObjectOwnership) > 0 {
		var owned []string
		for obj, ownerID := range scene.Continuity.ObjectOwnership {
			ownerLabel := ownerID
			if c, ok := charMap[ownerID]; ok {
				ownerLabel = visualLabel(c)
			}
			owned = append(owned, fmt.Sprintf("%s holding %s", ownerLabel, obj))
		}
		parts = append(parts, "continuity: "+strings.Join(owned, "; "))
	}
	if len(scene.Actions) > 0 {
		grounded := make([]string, len(scene.Actions))
		for i, act := range scene.Actions {
			grounded[i] = groundCharacterNames(act, bible)
		}
		parts = append(parts, "action: "+strings.Join(grounded, ", "))
	}
	if scene.CameraMotion != "" {
		parts = append(parts, "composition suitable for "+scene.CameraMotion)
	}

	return strings.Join(parts, ", "), preset.NegativePrompt
}

func visualLabel(c CharacterProfile) string {
	if et := strings.TrimSpace(c.EntityType); et != "" {
		return et
	}
	return c.Name
}

func formatCharacterVisual(c CharacterProfile) string {
	label := visualLabel(c)
	var traits []string
	if c.PhysicalAppearance != "" {
		traits = append(traits, c.PhysicalAppearance)
	}
	if c.FaceAndHairstyle != "" {
		traits = append(traits, c.FaceAndHairstyle)
	}
	if c.Clothing != "" && !strings.EqualFold(strings.TrimSpace(c.Clothing), "none") {
		traits = append(traits, "wearing "+c.Clothing)
	}
	if len(c.Colors) > 0 {
		traits = append(traits, "colors: "+strings.Join(c.Colors, ", "))
	}
	if len(traits) == 0 {
		return label
	}
	return fmt.Sprintf("%s (%s)", label, strings.Join(traits, ", "))
}

// groundCharacterNames replaces proper character names with their concrete entity_type
// so image models never misinterpret literal words in a name (e.g., "Prince" -> royal boy).
func groundCharacterNames(text string, bible []CharacterProfile) string {
	out := text
	for _, c := range bible {
		et := strings.TrimSpace(c.EntityType)
		name := strings.TrimSpace(c.Name)
		if et == "" || name == "" {
			continue
		}
		// Avoid duplicating "the monkey the monkey" when description already says "the monkey Prince Dubey".
		out = strings.ReplaceAll(out, "the "+et+" "+name, "the "+et)
		out = strings.ReplaceAll(out, et+" "+name, "the "+et)
		out = strings.ReplaceAll(out, name+" the "+et, "the "+et)
		out = strings.ReplaceAll(out, name, "the "+et)
	}
	return out
}
