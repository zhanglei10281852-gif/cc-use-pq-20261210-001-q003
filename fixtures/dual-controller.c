#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>

#define PROBE __attribute__((noinline, noclone))
#ifndef FIRMWARE
#define FIRMWARE 0
#endif

static volatile unsigned observations;

/* Generic probes: shared stages that carry no slot attribution. When the
   device reports a stage only through these, the trace cannot prove which
   item the stage belonged to. */
PROBE void cycle_begin(void) { observations += 1; }
PROBE void valid_scan(void) { observations += 2; }
PROBE void uncertain_scan(void) { observations += 3; }
PROBE void battery_lane(void) { observations += 5; }
PROBE void optical_lane(void) { observations += 7; }
PROBE void mixed_lane(void) { observations += 11; }
PROBE void review_lane(void) { observations += 13; }
PROBE void route_commit(void) { observations += 17; }
PROBE void cycle_end(void) { observations += 19; }

/* Slot-attributed probes: the handoff relation. A stage reported through a
   slot probe is tied to that intake slot no matter which worker thread ran
   it, so stages can be associated to the same item across threads. */
PROBE void first_cycle_begin(void) { observations += 101; }
PROBE void first_valid_scan(void) { observations += 102; }
PROBE void first_uncertain_scan(void) { observations += 103; }
PROBE void first_battery_lane(void) { observations += 105; }
PROBE void first_optical_lane(void) { observations += 107; }
PROBE void first_mixed_lane(void) { observations += 111; }
PROBE void first_review_lane(void) { observations += 113; }
PROBE void first_route_commit(void) { observations += 117; }
PROBE void first_cycle_end(void) { observations += 119; }
PROBE void second_cycle_begin(void) { observations += 201; }
PROBE void second_valid_scan(void) { observations += 202; }
PROBE void second_uncertain_scan(void) { observations += 203; }
PROBE void second_battery_lane(void) { observations += 205; }
PROBE void second_optical_lane(void) { observations += 207; }
PROBE void second_mixed_lane(void) { observations += 211; }
PROBE void second_review_lane(void) { observations += 213; }
PROBE void second_route_commit(void) { observations += 217; }
PROBE void second_cycle_end(void) { observations += 219; }

enum { lane_battery, lane_optical, lane_mixed, lane_review };

struct intake {
    long grams;
    long millivolts;
    long reflectance;
    long readable;
    int route;
};

static struct intake items[2];
static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t scanned_cv = PTHREAD_COND_INITIALIZER;
static pthread_cond_t routed_cv = PTHREAD_COND_INITIALIZER;
static unsigned scanned;
static unsigned routed;

/* FIRMWARE 2 keeps slot attribution for the first item only: the second
   item is processed through the shared generic probes, so its stages
   cannot be associated to it from the trace. */
static int unattributed(long item) {
    return FIRMWARE == 2 && item == 1;
}

static void emit_begin(long item) {
    if (unattributed(item)) { cycle_begin(); return; }
    if (item == 0) first_cycle_begin(); else second_cycle_begin();
}

static void emit_phase(long item, int certain) {
    if (unattributed(item)) {
        if (certain) valid_scan(); else uncertain_scan();
        return;
    }
    if (item == 0) {
        if (certain) first_valid_scan(); else first_uncertain_scan();
    } else {
        if (certain) second_valid_scan(); else second_uncertain_scan();
    }
}

static void emit_route(long item, int route) {
    if (unattributed(item)) {
        if (route == lane_battery) battery_lane();
        else if (route == lane_optical) optical_lane();
        else if (route == lane_mixed) mixed_lane();
        else review_lane();
        return;
    }
    if (item == 0) {
        if (route == lane_battery) first_battery_lane();
        else if (route == lane_optical) first_optical_lane();
        else if (route == lane_mixed) first_mixed_lane();
        else first_review_lane();
    } else {
        if (route == lane_battery) second_battery_lane();
        else if (route == lane_optical) second_optical_lane();
        else if (route == lane_mixed) second_mixed_lane();
        else second_review_lane();
    }
}

static void emit_commit(long item) {
    if (unattributed(item)) { route_commit(); return; }
    if (item == 0) first_route_commit(); else second_route_commit();
}

static void emit_end(long item) {
    if (unattributed(item)) { cycle_end(); return; }
    if (item == 0) first_cycle_end(); else second_cycle_end();
}

static void scan_item(long item) {
    struct intake *current = &items[item];
    emit_begin(item);
    if (FIRMWARE == 3 && current->grams == 913) exit(71);
    if (!current->readable || current->grams < 200) {
        emit_phase(item, 0);
        current->route = lane_review;
    } else {
        emit_phase(item, !(FIRMWARE == 1 && current->reflectance == 700));
        if (current->millivolts >= 1500) current->route = lane_battery;
        else if (current->reflectance >= 650) current->route = lane_optical;
        else current->route = lane_mixed;
    }
}

static void *scan_work(void *ignored) {
    (void)ignored;
    for (long item = 0; item < 2; item++) {
        scan_item(item);
        pthread_mutex_lock(&lock);
        scanned |= 1u << item;
        pthread_cond_broadcast(&scanned_cv);
        pthread_mutex_unlock(&lock);
    }
    return NULL;
}

static void *route_work(void *ignored) {
    (void)ignored;
    for (long item = 0; item < 2; item++) {
        pthread_mutex_lock(&lock);
        while (!(scanned & (1u << item))) pthread_cond_wait(&scanned_cv, &lock);
        pthread_mutex_unlock(&lock);
        emit_route(item, items[item].route);
        pthread_mutex_lock(&lock);
        routed |= 1u << item;
        pthread_cond_broadcast(&routed_cv);
        pthread_mutex_unlock(&lock);
    }
    return NULL;
}

static void *commit_work(void *ignored) {
    (void)ignored;
    for (long item = 0; item < 2; item++) {
        pthread_mutex_lock(&lock);
        while (!(routed & (1u << item))) pthread_cond_wait(&routed_cv, &lock);
        pthread_mutex_unlock(&lock);
        emit_commit(item);
        emit_end(item);
    }
    return NULL;
}

int main(int argc, char **argv) {
    static const char lanes[4][8] = { "battery", "optical", "mixed", "review" };
    pthread_t scanner, router, committer;
    if (argc != 9) return 64;
    for (long item = 0; item < 2; item++) {
        items[item].grams = strtol(argv[1 + item * 4], NULL, 10);
        items[item].millivolts = strtol(argv[2 + item * 4], NULL, 10);
        items[item].reflectance = strtol(argv[3 + item * 4], NULL, 10);
        items[item].readable = strtol(argv[4 + item * 4], NULL, 10);
    }
    pthread_create(&scanner, NULL, scan_work, NULL);
    pthread_create(&router, NULL, route_work, NULL);
    pthread_create(&committer, NULL, commit_work, NULL);
    pthread_join(scanner, NULL);
    pthread_join(router, NULL);
    pthread_join(committer, NULL);
    puts(lanes[items[0].route]);
    puts(lanes[items[1].route]);
    return 0;
}
