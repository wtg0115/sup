/* Test-only state saturation and I/O faults. Production keeps no such controls. */
#include "relay.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <errno.h>
static const char *probe_kind,*probe_directory;
static void *fixture_relay;
static int fault_descriptor;
static void *probe_calloc(size_t count,size_t size);
static bool probe_terminal_save(TerminalSaved *saved);
static bool enabled(void) {
    char path[4096];snprintf(path,sizeof path,"%s/native-io-fault",probe_directory);return access(path,F_OK)==0;
}
static int probe_clock(clockid_t id,struct timespec *time) {
    char path[4096];snprintf(path,sizeof path,"%s/native-clock.txt",probe_directory);FILE *file=fopen(path,"r");
    unsigned long long wall=10000,mono=10000;if(file) { if(fscanf(file,"%llu %llu",&wall,&mono)!=2) wall=mono=10000;fclose(file); }
    uint64_t now=id==CLOCK_REALTIME?wall:mono;time->tv_sec=(time_t)(now/1000);time->tv_nsec=(long)(now%1000)*1000000;return 0;
}
static ssize_t fault_write(int fd,const void *bytes,size_t length) {
    if(fd==fault_descriptor) { errno=EIO;return -1; }return write(fd,bytes,length);
}
static bool probe_capture(Capture *capture,const unsigned char *bytes,size_t length,uint64_t epoch,unsigned rows,unsigned cols,uint64_t wall,uint64_t mono,uint64_t last) {
    if(enabled() && (!strcmp(probe_kind,"capture-error") || !strcmp(probe_kind,"order-error"))) {
        fault_descriptor=!strcmp(probe_kind,"capture-error")?capture->ansi:capture->order;
        return capture_chunk_with(capture,bytes,length,epoch,rows,cols,wall,mono,last,fault_write);
    }
    return capture_chunk(capture,bytes,length,epoch,rows,cols,wall,mono,last);
}
static bool probe_save(int directory,const char *name,const Json *value);
static ssize_t probe_read(int descriptor,void *bytes,size_t length);
#define calloc probe_calloc
#define terminal_save probe_terminal_save
#define clock_gettime probe_clock
#define capture_chunk probe_capture
#define save_atomic probe_save
#define read probe_read
#define main relay_program
#include "main.c"
#undef main
#undef read
#undef save_atomic
#undef capture_chunk
#undef clock_gettime
#undef terminal_save
#undef calloc
static void *probe_calloc(size_t count,size_t size) {
    void *value=calloc(count,size);if(count==1 && size==sizeof(Relay)) fixture_relay=value;return value;
}
static bool probe_terminal_save(TerminalSaved *saved) {
    Relay *r=fixture_relay;Json *ids=NULL;
    if(!strcmp(probe_kind,"cap-lock")) ids=r->lock_ids;
    else if(!strcmp(probe_kind,"cap-clear")) ids=r->clear_ids;
    else if(!strcmp(probe_kind,"cap-exit")) ids=r->command_ids[0];
    else if(!strcmp(probe_kind,"cap-ps")) ids=r->command_ids[1];
    else if(!strcmp(probe_kind,"cap-confirm")) ids=r->confirm_ids;
    else if(!strcmp(probe_kind,"cap-deny")) ids=r->deny_ids;
    else if(!strcmp(probe_kind,"cap-approval")) ids=r->approval_ids;
    else if(!strcmp(probe_kind,"cap-window")) ids=r->approved_windows;
    else if(!strcmp(probe_kind,"cap-input")) ids=r->wire_ids[0];
    else if(!strcmp(probe_kind,"cap-submit")) ids=r->wire_ids[1];
    if(ids) {
        for(unsigned i=0;i<65536;i++) {
            Json *entry=node(J_STRING);char id[32];snprintf(id,sizeof id,"seen-%u",i);
            if(!entry || !(entry->string=strdup(id))) { json_free(entry);return false; }
            entry->length=strlen(id);entry->next=ids->child;ids->child=entry;ids->length++;
        }
        char path[4096];snprintf(path,sizeof path,"%s/native-capacity.json",probe_directory);FILE *file=fopen(path,"w");
        if(!file) return false;
        fprintf(file,"{\"count\":%zu}",ids->length);fclose(file);
    }
    bool ok=terminal_save(saved);if(!strcmp(probe_kind,"wide")) saved->size.ws_col=1001;return ok;
}
static bool probe_save(int directory,const char *name,const Json *value) {
    Relay *r=fixture_relay;
    if(!strcmp(name,"status.json")) {
        char path[4096];snprintf(path,sizeof path,"%s/native-queues.json",probe_directory);FILE *file=fopen(path,"w");
        if(file) { fprintf(file,"{\"queued\":%zu,\"capacity\":%zu,\"held\":%zu,\"last_input_mono\":%llu,\"plain_enter_epoch\":%llu}",r->output.length,r->output.capacity,r->held.length,(unsigned long long)r->last_input_mono,(unsigned long long)r->state.plain_enter_epoch);fclose(file); }
    }
    if(enabled() && ((!strcmp(probe_kind,"status-error") && !strcmp(name,"status.json")) ||
        (!strcmp(probe_kind,"receipt-error") && !strcmp(name,"deny-receipt.json")))) return false;
    return save_atomic(directory,name,value);
}
static ssize_t probe_read(int descriptor,void *bytes,size_t length) {
    static size_t received;ssize_t count=read(descriptor,bytes,length);
    if(descriptor==0 && count>0) {
        received+=(size_t)count;char path[4096];snprintf(path,sizeof path,"%s/native-read.json",probe_directory);FILE *file=fopen(path,"w");
        if(file) { struct timespec time;probe_clock(CLOCK_MONOTONIC,&time);fprintf(file,"{\"bytes\":%zu,\"mono\":%llu}",received,(unsigned long long)time.tv_sec*1000+(unsigned long long)time.tv_nsec/1000000);fclose(file); }
    }
    return count;
}
int main(int argc,char **argv) {
    if(argc!=4) return 125;
    probe_kind=argv[1];probe_directory=argv[2];char *args[]={argv[0],argv[3],NULL};return relay_program(2,args);
}
