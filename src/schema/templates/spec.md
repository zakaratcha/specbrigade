# Изменение спецификации

<оставь только нужные разделы>

## Purpose

<только для новой функциональности; в delta существующей этого раздела нет>

## ADDED Requirements

### Requirement: <имя>
<поведение: SHALL или MUST NOT>

#### Scenario: <имя>
- **GIVEN** <исходное состояние>
- **WHEN** <действие>
- **THEN** <результат>

## MODIFIED Requirements

### Requirement: <имя, как в постоянной спецификации>
<изменённое поведение: SHALL или MUST NOT>

#### Scenario: <имя исходного сценария>
- **GIVEN** <исходное состояние>
- **WHEN** <действие>
- **THEN** <результат>

## REMOVED Requirements

### Requirement: <имя, как в постоянной спецификации>
**Reason**: <почему снимается>
**Migration**: <как обойтись без него>

## RENAMED Requirements

- FROM: `### Requirement: <старое имя>`
- TO: `### Requirement: <новое имя>`
