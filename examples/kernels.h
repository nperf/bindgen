#pragma once
#include <stdint.h>

typedef double sample_t;

int signum(int32_t value);
/** Multiply every selected sample by factor in place. */
void scale(int n, sample_t *x, int stride, sample_t factor);
float sum(int n, const float *x);
